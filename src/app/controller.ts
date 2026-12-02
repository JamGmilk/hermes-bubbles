/**
 * The app-facing controller.
 *
 * Owns one socket and the multi-session store, and exposes them to React through
 * `subscribe()`/`getSnapshot()` (consumed with `useSyncExternalStore`).
 *
 * Framework-free on purpose: the whole session lifecycle — open, focus, route,
 * send, stop, switch model — is exercisable with a fake socket and no renderer.
 * See AGENTS.md 铁律 1–2.
 */

import { attachMethodFor, type Attachment, type AttachmentKind, type MessageAttachment } from "../core/attachments";
import {
  isWithdrawalEvent,
  withdrawalsFrom,
  type CardWithdrawal,
} from "../core/cards";
import {
  fenceQuery,
  isBusyRefusal,
  mutationFence,
  newRequestId,
  type MutationFence,
  type MutationSnapshot,
} from "../core/mutation";
import { EventDedupe } from "../core/dedupe";
import { sessionContextBlock, type ContextBlock, type ContextSourceMessage } from "../core/context";
import { messagesFor, normalizeLocale, type Locale } from "../core/i18n";
import { editTargetFor, retitleStoredSession } from "../core/sessions";
import { AUTOMATION_SESSION_SOURCES, recentSessions } from "../core/listing";
import { reduceEvent, type GatewayEvent } from "../core/reduce";
import {
  ackUserInActive,
  activeTimeline,
  appendUserToActive,
  bindSnapshot,
  closeTab,
  emptyMultiState,
  focus,
  openDraft,
  openStored,
  replaceHistory,
  routeEvent,
  settleActive,
  timelineOf,
  withWorkspace,
  type MultiState,
} from "../core/sessions";
import { parseCommandInput, parseDispatch, type DispatchResult } from "../core/slash";
import { readReceipts, writeReceipt, type ReceiptStorage } from "../core/receipts";
import type { TurnNotice } from "../core/notify";
import type { TimelineItem } from "../core/types";
import { createCwdParams, type WorkspacesPayload } from "../core/workspaces";
import { parseGitStatus, type GitInfo, type GitStatusPayload } from "../core/gitinfo";
import type { ProjectNode, ProjectsTree } from "../core/projects";
import type { ServerRequest } from "../gateway/channel";
import { GatewayClient, type ConnectionState } from "../gateway/client";

/**
 * One row of the stored-session list the history panel renders.
 *
 * Both transports produce it: the gateway's `session.list` RPC and the
 * dashboard's `GET /api/sessions`. Fields either may omit (`preview`,
 * `message_count`, `source`) stay optional so neither shape needs a cast.
 */
export interface StoredListRow {
  id: string;
  title: string;
  preview: string;
  /** Unix **seconds** — `core/reltime.ts` formats it, nothing else scales it. */
  started_at: number;
  message_count: number;
  source?: string;
}

export interface ServerRequestCard {
  id: string;
  method: string;
  params: Record<string, unknown>;
  /**
   * Runtime id of the session that asked (`params.session_id`).
   *
   * One socket carries every session's requests, so this is the only thing that
   * says which transcript the card belongs to. Without it the page drew every
   * card in whichever session was focused — a question asked in a background
   * session showed up (and could be answered) in the one on screen.
   */
  sessionId: string;
  respond: (result: Record<string, unknown>) => void;
  fail: (code: number, message: string) => void;
}

export interface ControllerOptions {
  urlProvider: () => Promise<string>;
  socketFactory?: (url: string) => WebSocket;
  onServerRequest?: (card: ServerRequestCard) => void;
  /** Workspace restored from storage — the directory the next new chat starts in. */
  initialWorkspace?: string;
  /** Persist a workspace pick (the page backs this with localStorage). */
  persistWorkspace?: (cwd: string) => void;
  /**
   * Where attachment receipts live (the page passes `localStorage`).
   *
   * A send's attachments are recorded here because NO history projection the
   * gateway offers keeps them: `session.resume` and the REST messages route
   * both return the display projection, which rewrites a user row to the typed
   * text and drops every `@file:` / `@image:` line.
   */
  receiptStore?: ReceiptStorage | null;
  /** Profile scope for receipt keys; absent means the default profile. */
  profile?: string | null;
}

/** Server→client requests this page renders. Anything else is answered `-32601`. */
const HANDLED_REQUESTS = new Set(["approval", "clarify"]);

/**
 * A request the backend withdrew before it was answered (see `core/cards.ts`).
 *
 * `request.cancel` is per-session; `approval.cancelled` is a global broadcast
 * carrying the ids it dropped. Both mean "this card is gone" — a card left on
 * screen keeps offering buttons for a request whose wait already returned, and
 * the human would answer into nothing.
 */
export type ServerRequestWithdrawal = CardWithdrawal;

export interface ModelOptionProvider {
  slug: string;
  name: string;
  models: string[];
  is_current?: boolean;
  authenticated?: boolean;
  warning?: string;
}

export class ChatController {
  private readonly client: GatewayClient;
  private readonly dedupe = new EventDedupe();
  private readonly listeners = new Set<() => void>();
  private state: MultiState = emptyMultiState;
  private connection: ConnectionState = "idle";
  private detail = "";
  private resyncing = false;
  private cardSink: ((card: ServerRequestCard) => void) | null = null;
  /**
   * Requests that arrived while the page was unmounted.
   *
   * The backend blocks on an answer (clarify waits 3600s), so refusing a request
   * that arrives mid-navigation would break the turn. Park it and replay it when
   * the page mounts again.
   */
  private pendingCards: ServerRequestCard[] = [];
  /**
   * Requests the backend withdrew while the page was unmounted.
   *
   * Same parking rule as `pendingCards`: the page subscribes on mount, so an id
   * that was cancelled in between must still reach it, or a card replayed from
   * `pendingCards` would outlive the request it answers.
   */
  private pendingWithdrawals: ServerRequestWithdrawal[] = [];
  /** Desktop-notification sink (see `setNoticeSink`). */
  private noticeSink: ((notice: TurnNotice) => void) | null = null;
  /** Page sink for withdrawn cards (see `setWithdrawalSink`). */
  private withdrawalSink: ((withdrawal: ServerRequestWithdrawal) => void) | null = null;
  /** Auth-aware REST transport, injected by the page (SDK.fetchJSON). */
  private http: ((path: string, init: RequestInit) => Promise<unknown>) | null = null;
  /** Storage sink for workspace picks; absent means "this document only". */
  private persistWorkspace: ((cwd: string) => void) | null = null;
  /**
   * Where the attachment receipts live (the page passes `localStorage`).
   *
   * Injected rather than reached for directly: `core/` and the controller must
   * stay free of `window` so the send/resume paths stay testable (铁律 1).
   */
  private receiptStore: ReceiptStorage | null = null;
  /** Profile whose receipts and storage keys apply; absent means the default one. */
  private profileName: string | null = null;

  /** Point the controller at a storage sink and a profile scope for receipts. */
  setReceiptStore(store: ReceiptStorage | null, profile?: string | null): void {
    this.receiptStore = store;
    this.profileName = profile ?? null;
  }

  /** The stored session id behind a live runtime id, when the tab knows it. */
  private storedIdFor(runtimeId: string): string | null {
    return this.state.tabs.find((tab) => tab.runtimeId === runtimeId)?.storedId ?? null;
  }

  setHttpFetcher(fn: ((path: string, init: RequestInit) => Promise<unknown>) | null): void {
    this.http = fn;
  }
  /** Locale for controller-emitted strings (notices, errors). The page keeps it current. */
  private locale: Locale = normalizeLocale(null);

  setLocale(locale: Locale): void {
    this.locale = locale;
  }

  /** The receipt storage, or null when the page could not provide one. */
  private receipts(): ReceiptStorage | null {
    return this.receiptStore;
  }

  constructor(options: ControllerOptions) {
    this.cardSink = options.onServerRequest ?? null;
    this.persistWorkspace = options.persistWorkspace ?? null;
    this.receiptStore = options.receiptStore ?? null;
    this.profileName = options.profile ?? null;
    this.state = { ...emptyMultiState, workspace: (options.initialWorkspace ?? "").trim() };
    this.client = new GatewayClient({
      urlProvider: options.urlProvider,
      socketFactory: options.socketFactory,
      // The transport renders its own failure sentences, so it reads the catalog
      // in whatever language the page is currently in.
      messages: () => messagesFor(this.locale),
      onState: (state, detail) => {
        this.connection = state;
        this.detail = detail ?? "";
        if (state !== "open") {
          const sessions: MultiState["sessions"] = {};
          for (const [key, timeline] of Object.entries(this.state.sessions)) {
            sessions[key] = { items: timeline.items, meta: { ...timeline.meta, connected: false } };
          }
          this.state = { ...this.state, sessions };
        }
        this.emit();
      },
      onEvent: (event) => this.handleEvent(event),
      onServerRequest: (request) => this.handleServerRequest(request),
    });
  }

  // ── React interop ────────────────────────────────────────────────────────

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): MultiState => this.state;

  getConnection = (): { state: ConnectionState; detail: string } => ({
    state: this.connection,
    detail: this.detail,
  });

  /** The focused tab's timeline — what the transcript renders. */
  getActiveTimeline = () => activeTimeline(this.state);

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  private setState(next: MultiState): void {
    this.state = next;
    this.emit();
  }

  /** Cards parked while the page was unmounted, for the remounting page. */
  takeParkedCards(): ServerRequestCard[] {
    const parked = this.pendingCards;
    this.pendingCards = [];
    return parked;
  }

  /** Withdrawals parked while the page was unmounted (see `pendingWithdrawals`). */
  takeParkedWithdrawals(): ServerRequestWithdrawal[] {
    const parked = this.pendingWithdrawals;
    this.pendingWithdrawals = [];
    return parked;
  }

  setServerRequestSink(sink: ((card: ServerRequestCard) => void) | null): void {
    this.cardSink = sink;
  }

  /**
   * Page sink for "this card is withdrawn".
   *
   * Cleared with the card sink on unmount and replayed from
   * `pendingWithdrawals` on the next mount, so the two always move together.
   */
  setWithdrawalSink(sink: ((withdrawal: ServerRequestWithdrawal) => void) | null): void {
    this.withdrawalSink = sink;
  }

  /** Desktop-notification sink. Set by the page; absent means "notify nobody". */
  setNoticeSink(sink: ((notice: TurnNotice) => void) | null): void {
    this.noticeSink = sink;
  }

  /**
   * Every RPC goes through here so the socket is guaranteed before the frame is
   * sent.
   *
   * Calling `client.request` directly is how the page shipped a
   * "gateway not connected" banner: the call raced the async connect and failed
   * on a socket that came up milliseconds later. Routing everything through one
   * guarded helper makes that impossible to reintroduce by accident.
   */
  /**
   * An auth-aware REST call.
   *
   * Uses the injected `fetchJSON` (the SDK's, which carries the session token),
   * never a bare `fetch` — see AGENTS.md: a bare fetch 401s against this server.
   */
  private async fetchJSON<T = unknown>(path: string, init: { method: string; body?: unknown }): Promise<T> {
    if (!this.http) throw new Error("REST transport unavailable");
    return this.http(path, {
      method: init.method,
      headers: { "Content-Type": "application/json" },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    }) as Promise<T>;
  }

  private async rpc<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    await this.client.ensureOpen();
    return this.client.request<T>(method, params);
  }

  // ── lifecycle ────────────────────────────────────────────────────────────

  dispose(): void {
    this.client.dispose();
    this.listeners.clear();
  }

  /** Connect (if needed) and make sure there is at least one open tab. */
  async start(): Promise<void> {
    await this.client.ensureOpen();
    if (!this.state.tabs.length) {
      this.setState(openDraft(this.state));
      await this.ensureSession();
    }
  }

  /** A fresh chat tab. */
  async newSession(): Promise<void> {
    this.setState(openDraft(this.state));
    await this.ensureSession();
  }

  // ── workspace ────────────────────────────────────────────────────────────

  /**
   * The directory the next NEW chat starts in ("" = the gateway's default).
   *
   * Already-created sessions keep the cwd the backend stamped on them: changing
   * this never moves a running conversation.
   */
  getWorkspace(): string {
    return this.state.workspace;
  }

  /** Pick the workspace for the next new chat, and remember it. */
  setWorkspace(cwd: string): void {
    const next = (cwd ?? "").trim();
    if (next === this.state.workspace) return;
    this.setState(withWorkspace(this.state, next));
    this.persistWorkspace?.(next);
  }

  /**
   * The user picked a directory in the workspace panel.
   *
   * `setWorkspace` alone is not enough: the page mints a session on load, in
   * whatever directory was current then, and the backend stamps `cwd` on the row
   * at `session.create` — a session can never be moved afterwards. So picking a
   * repo and then typing used to deliver the message into the page-load session,
   * i.e. straight back into the default directory. When the open tab has not been
   * spoken into, replace it: there is nothing in it to lose.
   *
   * The pick also gets spent by the next create (see `ensureSession`), which is
   * what makes a new chat you did not aim anywhere land in the default directory.
   */
  async pickWorkspace(cwd: string): Promise<void> {
    const next = (cwd ?? "").trim();
    if (next === this.state.workspace) return;
    this.setWorkspace(next);
    if (!next) return;

    const key = this.state.activeKey;
    const tab = key ? this.state.tabs.find((candidate) => candidate.key === key) : undefined;
    if (!key || !tab) return;
    // An untouched conversation has nothing to lose: neither its rows nor its
    // directory were ever used. Proof of use is content or a running turn, not
    // `storedId` — every created session carries one.
    const timeline = timelineOf(this.state, key);
    if (timeline.items.length > 0 || timeline.meta.running) return;

    this.setState(closeTab(this.state, key));
    await this.newSession();
  }

  /**
   * Projects + discovered repos a fresh chat may start in.
   *
   * REST rather than RPC: `/api/chat/workspaces` is the same endpoint the
   * dashboard's own `/chat` picker uses, so both surfaces offer one list. The
   * payload is profile-scoped server-side; `scan` asks the host to re-walk its
   * discovery roots first.
   */
  async listWorkspaces(scan = false): Promise<WorkspacesPayload> {
    const path = scan ? "/api/chat/workspaces?scan=1" : "/api/chat/workspaces";
    const payload = await this.fetchJSON<WorkspacesPayload>(path, { method: "GET" });
    return payload ?? {};
  }

  /**
   * Git branch + working-tree state for one directory.
   *
   * This plugin's own host route (`plugin_api.py::/git`) rather than RPC: the
   * gateway answers only a branch (`config.get{key:"project"}`) and probes the
   * machine the gateway runs on. `null` means "render no badge" — not a repo, no
   * git on PATH, or an older installed copy of the plugin with no `/git` route.
   */
  async gitInfo(dir: string): Promise<GitInfo | null> {
    const path = (dir ?? "").trim();
    if (!path) return null;
    let payload: GitStatusPayload;
    try {
      payload = await this.fetchJSON<GitStatusPayload>(
        `/api/plugins/hermes-bubbles/git?path=${encodeURIComponent(path)}`,
        { method: "GET" },
      );
    } catch {
      return null;
    }
    if (!payload || payload.ok === false || !payload.is_repo) return null;
    return parseGitStatus(payload.status ?? "", payload.root ?? "", payload.truncated === true);
  }

  // ── projects ─────────────────────────────────────────────────────────────

  /**
   * Projects + their recent sessions, from the tree the desktop sidebar uses.
   *
   * `hydrate` is off in this call and the preview is deliberately tiny: the
   * backend resolves a git branch per distinct session cwd, and asking for the
   * whole tree on a Windows checkout is seconds, not milliseconds. The drill-in
   * (`projectSessions`) is what pays for the rest, one project at a time.
   */
  async projectsTree(previewLimit = 2, sessionLimit = 2000): Promise<ProjectsTree> {
    const result = await this.rpc<ProjectsTree>("projects.tree", {
      preview_limit: previewLimit,
      session_limit: sessionLimit,
    });
    return result ?? {};
  }

  /** One project's lanes, fully hydrated (every session, not just the preview). */
  async projectSessions(projectId: string, sessionLimit = 300): Promise<ProjectNode | null> {
    const result = await this.rpc<{ project: ProjectNode | null }>("projects.project_sessions", {
      project_id: projectId,
      session_limit: sessionLimit,
    });
    return result?.project ?? null;
  }

  /**
   * Rename a project (`projects.update {id, name}`).
   *
   * Only an explicit project has a `projects.db` row to patch — an auto node's
   * id is a repo path and the backend answers `5062`. The reply is the refreshed
   * `ProjectInfo`, not the tree, so the caller re-reads the tree to pick up the
   * new label.
   */
  async renameProject(projectId: string, name: string): Promise<void> {
    await this.rpc("projects.update", { id: projectId, name });
  }

  /**
   * Delete an explicit project (`projects.delete {id}`).
   *
   * Deletes the `projects` row and its folders (cascade); the sessions and the
   * directory itself stay on disk. Answers the whole project list, not the tree.
   */
  async deleteProject(projectId: string): Promise<void> {
    await this.rpc("projects.delete", { id: projectId });
  }

  /**
   * Attach to a stored session.
   *
   * `session.resume` reuses the live session when there is one, so reopening a
   * tab you already have open is cheap; the store dedupes the tab either way.
   */
  async openStoredSession(storedId: string, title: string): Promise<void> {
    await this.client.ensureOpen();
    this.setState(openStored(this.state, storedId, title));
    const key = `stored:${storedId}`;
    try {
      const snapshot = await this.client.request<Record<string, unknown>>("session.resume", {
        session_id: storedId,
        omit_messages: false,
      });
      // Re-attach the receipts written at send time: `session.resume` returns the
      // DISPLAY projection, which re-writes a user row's body to the typed text
      // and drops every `@file:` / `@image:` line, so the attachment rows would
      // otherwise be gone from a reopened transcript.
      const receipts = readReceipts(this.receipts(), storedId, this.profileName);
      this.setState(
        bindSnapshot(this.state, key, snapshot as never, {
          connected: this.connection === "open",
          receipts,
        }),
      );
    } catch (error) {
      this.setState(this.markError(key, error));
    }
  }

  focusSession(key: string): void {
    this.setState(focus(this.state, key));
  }

  /**
   * Focus whichever tab owns this runtime session, if any.
   *
   * Used by the notification click: a request is scoped to one session, and the
   * click is the human saying "show me the one that needs me". Resolved at click
   * time rather than at notification time because the tab may have been closed
   * and reopened (a new key) in between.
   */
  focusSessionId(sessionId: string): boolean {
    const key = sessionId ? this.state.tabs.find((tab) => tab.runtimeId === sessionId)?.key : undefined;
    if (!key) return false;
    this.focusSession(key);
    return true;
  }

  closeSession(key: string): void {
    this.setState(closeTab(this.state, key));
  }

  /**
   * Stored sessions for the sidebar: human conversations only.
   *
   * Automation rows (`cron` above all) are filtered out, because `session.list`
   * does not drop them (see `core/listing.ts`): a five-minute polling job
   * otherwise adds one untitled conversation to the panel every five minutes,
   * which is what a scheduled job is not.
   *
   * **The exclusion has to happen server-side, in SQL.** An earlier version
   * filtered the client list after over-fetching (`limit * 3`) over
   * `session.list` — and that quietly truncated the panel: a `limit` of 40 asked
   * for 120 gateway rows, one polling job at six-minute intervals filled all 120
   * within half a day, and the Recent list collapsed to the three conversations
   * newer than the gate. The store had 549. `GET /api/sessions` takes
   * `exclude_sources` and applies it in the WHERE clause, before LIMIT/OFFSET,
   * which is exactly what the dashboard's own sidebar uses. That is the primary
   * path; the RPC over-fetch below stays as the fallback for a host too old to
   * know the parameter or a page with no REST transport.
   *
   * `includeAutomation` is for callers looking a row up BY ID rather than
   * listing for a human — the delete confirmation. Filtering there would narrow
   * the search and report "gone" for a row that is merely automation-sourced,
   * so that path takes the plain gateway page.
   */
  async listSessions(
    limit = 100,
    options: { includeAutomation?: boolean } = {},
  ): Promise<StoredListRow[]> {
    if (!options.includeAutomation) {
      const scoped = await this.listRecentViaRest(limit);
      if (scoped) return scoped;
    }
    const asked = options.includeAutomation ? limit : limit * 3;
    const result = await this.rpc<{ sessions: StoredListRow[] }>("session.list", {
      limit: Math.min(Math.max(1, Math.floor(asked)), 200),
    });
    const rows = result.sessions ?? [];
    return options.includeAutomation ? rows : recentSessions(rows, limit);
  }

  /**
   * The Recent list through REST, with automation sources excluded in SQL.
   *
   * `null` (not an empty list) means "this route could not answer" — no REST
   * transport, or a host that refuses the request — so the caller falls back to
   * the gateway instead of rendering an empty history as the truth.
   *
   * The page size is clamped to 100: `/api/sessions` answers 422 above that, and
   * a refused request would silently demote every load to the gateway path.
   */
  private async listRecentViaRest(limit: number): Promise<StoredListRow[] | null> {
    if (!this.http) return null;
    const page = Math.min(Math.max(1, Math.floor(limit)), 100);
    const query = new URLSearchParams({
      limit: String(page),
      offset: "0",
      order: "recent",
      archived: "exclude",
      exclude_sources: AUTOMATION_SESSION_SOURCES.join(","),
    });
    if (this.profileName) query.set("profile", this.profileName);
    try {
      const payload = await this.fetchJSON<{ sessions?: StoredListRow[] }>(
        `/api/sessions?${query.toString()}`,
        { method: "GET" },
      );
      // The filter is already in SQL; running it again costs nothing and keeps
      // one definition of "conversation" (a host that ignored the parameter
      // would otherwise flood the panel).
      return recentSessions(payload?.sessions ?? [], page);
    } catch {
      return null;
    }
  }

  /**
   * Read a stored session's transcript as a context block.
   *
   * Goes through REST (`GET /api/sessions/{id}/messages`), NOT `session.history`:
   * that RPC is live-session-only (`_with_session` answers 4001 for a stored id)
   * and `session.resume` would make the row the backend's active session just
   * because the user pointed at it. The dashboard's own router reads the store
   * read-only, which is exactly the semantics wanted here.
   */
  async contextForStoredSession(storedId: string, title = ""): Promise<ContextBlock> {
    const payload = await this.fetchJSON<{ messages?: ContextSourceMessage[] }>(
      `/api/sessions/${encodeURIComponent(storedId)}/messages?limit=200&order=latest`,
      { method: "GET" },
    );
    return sessionContextBlock({ id: storedId, title }, payload?.messages ?? [], {
      locale: this.locale,
    });
  }

  /**
   * Give the focused tab a backend session if it does not have one.
   *
   * A draft becomes real here rather than at page load, so opening a second tab
   * does not mint a session the user never speaks into.
   */
  private async ensureSession(): Promise<string | null> {
    const key = this.state.activeKey;
    if (!key) return null;
    const tab = this.state.tabs.find((t) => t.key === key);
    if (!tab) return null;
    if (tab.runtimeId) return tab.runtimeId;

    const method = tab.storedId ? "session.resume" : "session.create";
    const workspace = this.state.workspace;
    const params = tab.storedId
      ? { session_id: tab.storedId, omit_messages: false }
      : { source: "desktop", ...createCwdParams(workspace) };
    const snapshot = await this.client.request<Record<string, unknown>>(method, params);
    this.setState(bindSnapshot(this.state, key, snapshot as never, { connected: this.connection === "open" }));
    // The pick aimed THIS session, and the backend pinned its cwd: clear it so
    // the chip falls back to the session's own directory and a new chat you did
    // not aim anywhere starts at the default instead of inheriting the choice.
    if (!tab.storedId && workspace) this.setWorkspace("");
    return (snapshot as { session_id?: string }).session_id ?? null;
  }

  private markError(key: string, error: unknown): MultiState {
    const message = error instanceof Error ? error.message : String(error);
    const timeline = timelineOf(this.state, key);
    const items: TimelineItem[] = [
      ...timeline.items,
      { kind: "notice", id: `err-${Date.now()}`, at: Date.now(), text: message, tone: "error" },
    ];
    return { ...this.state, sessions: { ...this.state.sessions, [key]: { items, meta: timeline.meta } } };
  }

  // ── sending ──────────────────────────────────────────────────────────────

  /**
   * Send a turn.
   *
   * A leading `/` is a command, not a message: it goes through
   * `command.dispatch` and the reply's `type` decides what happens next.
   */
  async send(text: string, attachments: readonly MessageAttachment[] = []): Promise<boolean> {
    const trimmed = text.trim();
    // A photo with no caption is a normal thing to send: the turn is the
    // attachment. Text-only sends keep their old guard.
    // `false` means "nothing was sent", which is what the page needs to know
    // before it clears the composer's tray: clearing on a refused send threw the
    // user's pick away with no trace.
    if (!trimmed && !attachments.length) return false;

    // With every tab closed there is no session to attach to. The composer stays
    // live in that state (a dashboard with no chat open is not a dead input box),
    // so sending mints a session first.
    if (!this.state.activeKey) await this.newSession();

    const command = trimmed ? parseCommandInput(trimmed) : null;
    if (command) {
      await this.dispatchCommand(command.name, command.arg);
      return true;
    }

    // `file.attach` stages the bytes in the session workspace and hands back an
    // `@file:` reference; the model only ever sees that reference if it is in
    // the prompt. Images are different — the gateway queues them on the session
    // and folds them in itself — so only file refs are appended here, and only
    // to the MODEL text, never to what the bubble shows.
    const refs = attachments.map((item) => item.ref).filter((ref): ref is string => Boolean(ref));
    const modelText = refs.length ? `${trimmed}\n\n${refs.join("\n")}`.trim() : trimmed;
    return this.submitMessage(modelText, trimmed, attachments);
  }

  /**
   * Run a slash command and apply its directive.
   *
   * The dispatch reply is a small instruction language (see the contract): most
   * shapes either show text or turn into a normal message. Anything unrecognised
   * becomes a visible notice rather than a silent no-op.
   */
  async dispatchCommand(name: string, arg: string): Promise<DispatchResult | null> {
    const runtimeId = this.state.tabs.find((t) => t.key === this.state.activeKey)?.runtimeId ?? null;
    let reply: unknown;
    try {
      reply = await this.client.request("command.dispatch", {
        name,
        arg: arg || undefined,
        session_id: runtimeId ?? undefined,
      });
    } catch (error) {
      this.notice(error instanceof Error ? error.message : String(error), "error");
      return null;
    }

    const directive = parseDispatch(reply);
    if (!directive) {
      this.notice(messagesFor(this.locale).slashUnrecognized(name), "error");
      return null;
    }

    switch (directive.type) {
      case "alias":
        // An alias names another command; run that rather than showing the target.
        return this.dispatchCommand((directive.target ?? "").replace(/^\//, ""), arg);
      case "exec":
      case "plugin":
        this.notice(directive.output || messagesFor(this.locale).slashDone(name));
        return directive;
      case "prefill":
        // The composer puts `message` in the box; the notice explains why.
        if (directive.notice) this.notice(directive.notice);
        return directive;
      case "send":
      case "skill":
        // `display` is what the user sees; `message` is what the model gets.
        await this.submitMessage(directive.message ?? "", directive.display || directive.message || "");
        if (directive.notice) this.notice(directive.notice);
        return directive;
      default:
        this.notice(
          messagesFor(this.locale).slashTypeUnsupported(name, String((directive as { type: string }).type)),
          "error",
        );
        return directive;
    }
  }

  /**
   * Submit a resolved message, with the text shown to the user when it differs.
   *
   * Sending while a turn is live is deliberately allowed: the gateway's busy path
   * decides whether the text queues, steers (injected into the running turn's
   * next tool result) or redirects, and reports which in `status`. The composer
   * used to disable itself instead, which is not how Hermes behaves elsewhere —
   * mid-turn input is a correction, not an error.
   */
  private async submitMessage(
    message: string,
    display: string,
    attachments: readonly MessageAttachment[] = [],
  ): Promise<boolean> {
    if (!message.trim() && !attachments.length) return false;
    const runtimeId = await this.ensureSession();
    if (!runtimeId) throw new Error(messagesFor(this.locale).sessionNotReady);
    const wasRunning = activeTimeline(this.state).meta.running;

    this.setState(appendUserToActive(this.state, display || message, attachments.slice()));
    const result = await this.client.request<{ status?: string; user_row_id?: number }>("prompt.submit", {
      session_id: runtimeId,
      text: message,
    });
    this.setState(ackUserInActive(this.state, result?.user_row_id));

    // Record what this turn carried BEFORE anything can drop it. Every history
    // projection the gateway offers strips the `@file:` / `@image:` lines, so a
    // reopened session has no way back to its attachments — this receipt is the
    // only record that survives, keyed by the row the backend just acked.
    if (attachments.length && typeof result?.user_row_id === "number") {
      const sessionId = this.storedIdFor(runtimeId) ?? runtimeId;
      writeReceipt(this.receipts(), sessionId, result.user_row_id, attachments, this.profileName);
    }

    // Tell the user what the backend did with a mid-turn message: without this
    // the text just sits in the transcript and looks ignored until the turn ends.
    if (wasRunning) {
      const status = result?.status;
      const t = messagesFor(this.locale);
      if (status === "steered") this.notice(t.steered, "info");
      else if (status === "redirected") this.notice(t.redirected, "info");
      else if (status === "queued") this.notice(t.queued, "info");
    }
    return true;
  }

  // ── per-message actions ──────────────────────────────────────────────────

  /**
   * Replace the focused turn's reply with a fresh one.
   *
   * The backend's own retry shape: a plain `session.undo` rewinds the last turn
   * WITHOUT resending it, so the caller re-submits to get a new reply. Two
   * differences from the initial send matter here:
   *
   *   - `session.undo` is destructive, so a failure is surfaced rather than
   *     swallowed; the transcript is untouched when it throws.
   *   - the re-submitted text is the ORIGINAL user text, which is what makes
   *     this a regenerate rather than a new message.
   */
  async regenerateAssistant(itemId: string): Promise<void> {
    const key = this.state.activeKey;
    if (!key) return;
    const runtimeId = await this.ensureSession();
    if (!runtimeId) throw new Error(messagesFor(this.locale).sessionNotReady);

    const timeline = timelineOf(this.state, key);
    const index = timeline.items.findIndex((entry) => entry.id === itemId);
    if (index < 0) throw new Error(messagesFor(this.locale).replyNotFound);

    // The turn's own user row is the nearest user item above the reply.
    let prompt: string | null = null;
    for (let i = index - 1; i >= 0; i -= 1) {
      const entry = timeline.items[i];
      if (entry && entry.kind === "user") {
        prompt = entry.text;
        break;
      }
    }
    if (prompt === null) throw new Error(messagesFor(this.locale).userMessageNotFound);

    // Drop the reply and everything after it, then rewind server-side.
    const kept = timeline.items.slice(0, index);
    this.setState({
      ...this.state,
      sessions: {
        ...this.state.sessions,
        [key]: { items: kept, meta: { ...timeline.meta, running: true, status: "" } },
      },
    });

    try {
      await this.client.request("session.undo", { session_id: runtimeId, intent: "retry" });
    } catch (error) {
      // Put the transcript back exactly as it was: the server kept its copy.
      this.setState({
        ...this.state,
        sessions: { ...this.state.sessions, [key]: { items: timeline.items, meta: timeline.meta } },
      });
      throw error;
    }

    const result = await this.client.request<{ status?: string; user_row_id?: number }>("prompt.submit", {
      session_id: runtimeId,
      text: prompt,
    });
    this.setState(ackUserInActive(this.state, result?.user_row_id));
  }

  /**
   * Fork the session into a new stored child, opened as a second tab.
   *
   * `count` and the idempotency key exist so a retried call returns the SAME
   * child instead of forking twice — the backend documents that as the desktop
   * client's contract, and a lost response is exactly when this is called again.
   */
  async branchSession(itemId?: string): Promise<void> {
    const key = this.state.activeKey;
    const tab = this.state.tabs.find((t) => t.key === key);
    if (!tab) return;

    const runtimeId = tab.runtimeId;
    if (!runtimeId) {
      // A draft with no live session has nothing to fork; branch the stored row.
      if (!tab.storedId) throw new Error(messagesFor(this.locale).sessionNotReady);
      const forked = await this.rpc<{ session_id: string; stored_session_id: string; title: string }>(
        "session.branch_stored",
        { parent_session_id: tab.storedId },
      );
      await this.openStoredSession(forked.stored_session_id, forked.title || tab.title);
      return;
    }

    // Branch at the assistant reply's own row when we can identify it, so the
    // child carries the history up to that message rather than the whole session.
    const items = timelineOf(this.state, key).items;
    const index = itemId ? items.findIndex((entry) => entry.id === itemId) : -1;
    let count: number | undefined;
    if (index >= 0) {
      // Count the durable rows at or before this item; the backend projects
      // `count` onto its stored history, and local-only rows have no row id.
      let rows = 0;
      for (let i = 0; i <= index; i += 1) {
        const entry = items[i];
        if (entry && "rowId" in entry && typeof entry.rowId === "number") rows += 1;
      }
      if (rows > 0) count = rows;
    }

    const forked = await this.rpc<{
      session_id: string;
      stored_session_id: string;
      title: string;
    }>("session.branch", {
      session_id: runtimeId,
      count,
      idempotency_key: `hb-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
    });

    // Open the child beside the parent rather than replacing it.
    await this.openStoredSession(forked.stored_session_id, forked.title || tab.title);
  }

  // ── stored-session management ────────────────────────────────────────────

  /**
   * The optimistic-concurrency fence a session mutation needs on 0.22.5+.
   *
   * Read fresh per attempt: a revision that changed since the sidebar rendered is
   * exactly what the fence exists to catch, and reusing a stale one just gets
   * refused. `null` when the backend has no snapshot route (older build), so the
   * request goes out the way it always did.
   */
  private async mutationFence(storedId: string): Promise<MutationFence | null> {
    try {
      const snapshot = await this.fetchJSON<MutationSnapshot>(
        `/api/sessions/${encodeURIComponent(storedId)}/mutation-snapshot`,
        { method: "GET" },
      );
      return mutationFence(snapshot ?? null, newRequestId());
    } catch {
      return null;
    }
  }

  /**
   * DELETE / PATCH, retried while the store still reports the row busy.
   *
   * `session.close` returns before the gateway has finished retiring the session,
   * so a mutation issued straight after it is answered `409 session_busy`
   * (`MUTATION_GUARD_REFUSALS`). Measured on 0.22.5, that window outlives a few
   * hundred milliseconds: retries at 200ms still lost, ~1.5s won. The fence also
   * has to be re-read per attempt, because the revision moves as the close
   * settles.
   *
   * Four attempts (~2s total) is a settle delay a human will not notice on a
   * delete; a longer one would need a progress indicator to be honest.
   */
  private async mutateStoredSession(
    storedId: string,
    init: { method: "DELETE" | "PATCH"; body?: Record<string, unknown> },
  ): Promise<unknown> {
    const RETRY_DELAYS_MS = [200, 500, 1200];
    const path = `/api/sessions/${encodeURIComponent(storedId)}`;
    let lastError: unknown = null;
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt - 1]));
      const fence = await this.mutationFence(storedId);
      const url = init.method === "DELETE" && fence ? `${path}?${fenceQuery(fence)}` : path;
      const body =
        init.method === "PATCH" ? { ...(init.body ?? {}), ...(fence ?? {}) } : undefined;
      try {
        return await this.fetchJSON(url, { method: init.method, body });
      } catch (error) {
        lastError = error;
        if (!isBusyRefusal(error)) throw error;
      }
    }
    throw lastError;
  }

  /**
   * Delete a stored session.
   *
   * Goes through REST (`DELETE /api/sessions/{id}`), NOT `session.delete`: the
   * RPC refuses with 4023 while a session is active anywhere, and a session
   * resumed for any reason stays active for a moment. REST works on the stored
   * row regardless and is what the desktop app uses for the same verb.
   *
   * Any tab holding this session is closed first so no tab is left pointing at
   * a deleted row.
   */
  async deleteStoredSession(storedId: string): Promise<void> {
    const openTab = this.state.tabs.find((tab) => tab.storedId === storedId);

    // Close the LIVE session first, on the server. Closing the tab is only a
    // local view operation: a still-live session re-persists its row after the
    // DELETE, so the row reappears and the delete looks like a no-op (the REST
    // call even returns ok).
    if (openTab?.runtimeId) {
      // Awaiting the close is the whole guarantee: once it returns the session is
      // no longer live, so the DELETE below cannot race a re-persist. (A blind
      // sleep here was both a race and untestable.)
      try {
        await this.client.request("session.close", { session_id: openTab.runtimeId });
      } catch {
        // Best effort: the DELETE below reports the real outcome.
      }
    }
    if (openTab) this.closeSession(openTab.key);

    // The fence is read AFTER the close: `session.close` itself advances the
    // row's revision, and a fence captured before it would be refused as stale.
    // `mutateStoredSession` re-reads it per attempt and rides out the short
    // `session_busy` window the close leaves behind.
    await this.mutateStoredSession(storedId, { method: "DELETE" });

    // REST answers `{ok: true}` even when the row is still active on the gateway
    // and will simply re-persist. Confirm it is actually gone rather than
    // reporting a success that did not happen. Unfiltered on purpose: this is a
    // lookup by id, and a filtered page could report "gone" for a row that is
    // merely automation-sourced.
    const still = await this.listSessions(200, { includeAutomation: true });
    if (still.some((row) => row.id === storedId)) {
      throw new Error(messagesFor(this.locale).deleteRefused);
    }
  }

  /**
   * Rename a stored session.
   *
   * REST `PATCH /api/sessions/{id}` — the same call the desktop app makes.
   * `session.title` was the obvious-looking choice and it "works", but only for
   * a LIVE session: reaching a runtime id means resuming the row, which makes it
   * active and then blocks a later delete with 4023. PATCH addresses the stored
   * row directly, so renaming has no side effect on liveness.
   */
  async renameStoredSession(storedId: string, title: string): Promise<string> {
    const next = title.trim();
    if (!next) throw new Error(messagesFor(this.locale).titleRequired);

    const result = await this.mutateStoredSession(storedId, {
      method: "PATCH",
      body: { title: next },
    });
    const finalTitle = (result as { title?: string } | null)?.title || next;

    this.setState({ ...this.state, tabs: retitleStoredSession(this.state.tabs, storedId, finalTitle) });
    return finalTitle;
  }

  /**
   * Edit an already-sent message and continue from there.
   *
   * The desktop app's shape: interrupt whatever is running, then submit the
   * corrected text with `truncate_before_row_id` + `confirm_truncate` so the
   * backend drops that turn and everything after it. A target without a durable
   * row id is refused rather than sent as a cut the gateway would reject.
   */
  async editAndResend(itemId: string, text: string): Promise<void> {
    const key = this.state.activeKey;
    if (!key) return;
    const next = text.trim();
    if (!next) return;

    const runtimeId = await this.ensureSession();
    if (!runtimeId) throw new Error(messagesFor(this.locale).sessionNotReady);

    const timeline = timelineOf(this.state, key);
    const target = editTargetFor(
      timeline.items as { kind: string; id: string; text?: string; rowId?: number }[],
      itemId,
    );
    if (!target) throw new Error(messagesFor(this.locale).editUnavailable);
    if (target.rowId === null) throw new Error(messagesFor(this.locale).editNoAnchor);

    // Whatever is running would fight the truncation.
    if (timeline.meta.running) {
      try {
        await this.client.request("session.interrupt", { session_id: runtimeId });
      } catch {
        // Best effort; the submit is gated server-side either way.
      }
    }

    const cutIndex = timeline.items.findIndex((item) => item.id === itemId);
    const kept = timeline.items.slice(0, cutIndex);
    this.setState({
      ...this.state,
      sessions: {
        ...this.state.sessions,
        [key]: { items: kept, meta: { ...timeline.meta, running: true, status: "" } },
      },
    });
    this.setState(appendUserToActive(this.state, next));

    try {
      const result = await this.client.request<{ status?: string; user_row_id?: number }>("prompt.submit", {
        session_id: runtimeId,
        text: next,
        truncate_before_row_id: target.rowId,
        confirm_truncate: true,
        // Only meaningful when the cut empties the transcript; the gateway
        // ignores it for a non-empty prefix.
        ...(kept.length === 0 ? { confirm_empty_truncate: true } : {}),
        // A cut of more than one user turn is a deep truncate on newer gateways.
        ...(target.userTurnsRemoved > 1 ? { confirm_deep_truncate: true } : {}),
      });
      this.setState(ackUserInActive(this.state, result?.user_row_id));
    } catch (error) {
      // The server kept its copy; put the transcript back.
      this.setState({
        ...this.state,
        sessions: { ...this.state.sessions, [key]: { items: timeline.items, meta: timeline.meta } },
      });
      throw error;
    }
  }

  /** Append a local notice line to the focused transcript. */
  notice(text: string, tone: "info" | "error" = "info"): void {
    const key = this.state.activeKey;
    if (!key) return;
    const timeline = timelineOf(this.state, key);
    const items: TimelineItem[] = [
      ...timeline.items,
      { kind: "notice", id: `n-${Date.now()}-${timeline.items.length}`, at: Date.now(), text, tone },
    ];
    this.setState({ ...this.state, sessions: { ...this.state.sessions, [key]: { items, meta: timeline.meta } } });
  }

  async interrupt(): Promise<void> {
    const runtimeId = this.state.tabs.find((t) => t.key === this.state.activeKey)?.runtimeId;
    if (!runtimeId) return;
    try {
      await this.client.request("session.interrupt", { session_id: runtimeId });
    } catch {
      // A failed stop RPC does not mean the turn is still running; the settle
      // below is what the UI needs either way.
    }
    this.setState(settleActive(this.state));
  }

  // ── model & reasoning ────────────────────────────────────────────────────

  /** Provider/model inventory for the picker. */
  async listModels(): Promise<{ providers: ModelOptionProvider[]; model: string; provider: string }> {
    const runtimeId = this.state.tabs.find((t) => t.key === this.state.activeKey)?.runtimeId;
    const result = await this.rpc<{
      providers: ModelOptionProvider[];
      model: string;
      provider: string;
    }>("model.options", runtimeId ? { session_id: runtimeId } : {});
    return { providers: result.providers ?? [], model: result.model ?? "", provider: result.provider ?? "" };
  }

  /**
   * Switch the focused session's model.
   *
   * The value carries a `--provider` suffix because the backend parses the pair
   * out of one string. ` --session` keeps a pick scoped to this tab instead of
   * rewriting the profile default.
   */
  async setModel(
    model: string,
    provider: string,
    options: { sessionOnly?: boolean; confirmExpensive?: boolean } = {},
  ): Promise<{ deferred?: boolean; confirmRequired?: boolean; confirmMessage?: string }> {
    const runtimeId = this.state.tabs.find((t) => t.key === this.state.activeKey)?.runtimeId;
    const scope = options.sessionOnly === false ? "" : " --session";
    const result = await this.rpc<{
      confirm_required?: boolean;
      confirm_message?: string;
      deferred?: boolean;
      warning?: string;
    }>("config.set", {
      session_id: runtimeId ?? undefined,
      key: "model",
      value: `${model} --provider ${provider}${scope}`,
      ...(options.confirmExpensive ? { confirm_expensive_model: true } : {}),
    });
    // A `confirm_required` reply has applied NOTHING: the pick is still the
    // user's to accept or drop. Its message belongs in the confirmation dialog,
    // not in the transcript, where a notice was the only trace of a decision the
    // client could no longer make. The same text usually rides in `warning`, so a
    // notice here would also print it twice.
    const confirmRequired = result?.confirm_required === true;
    if (!confirmRequired && result?.warning) this.notice(result.warning);
    return {
      deferred: result?.deferred,
      confirmRequired,
      confirmMessage: result?.confirm_message,
    };
  }

  /** Set the reasoning level for the focused session. */
  async setReasoning(level: string): Promise<void> {
    const runtimeId = this.state.tabs.find((t) => t.key === this.state.activeKey)?.runtimeId;
    await this.rpc("config.set", {
      session_id: runtimeId ?? undefined,
      key: "reasoning",
      value: level,
      scope: "session",
    });
  }

  /**
   * Read the current dangerous-command approval mode.
   *
   * `config.get` reports `{value}` for `approvals.mode`; the value is `manual`
   * (ask before every guarded command), `smart` (only ask for the risky ones)
   * or `off` (never ask). This is a **profile-scoped** setting, not a session
   * one: the backend has no per-conversation approval override, so switching
   * here changes it for every conversation on this profile — the UI says so.
   */
  async getApprovalMode(): Promise<string> {
    const result = await this.rpc<{ value?: string }>("config.get", { key: "approvals.mode" });
    return (result?.value ?? "").trim();
  }

  /** Persist the approval mode (`approvals.mode`) for this profile. */
  async setApprovalMode(mode: string): Promise<void> {
    await this.rpc("config.set", { key: "approvals.mode", value: mode });
  }

  // ── attachments ──────────────────────────────────────────────────────────

  /**
   * Stage one file.
   *
   * The browser can only supply bytes — there is no host path to hand over — so
   * images and PDFs go through the base64 variants and everything else through
   * `file.attach`'s `data_url`. The reply's `ref_text` is what the composer
   * inserts.
   */
  async attachFile(
    file: { name: string; type: string; size: number; dataUrl: (onRead?: (fraction: number) => void) => Promise<string> },
    id: string,
    onProgress?: (patch: { phase?: Attachment["phase"]; readProgress?: number }) => void,
  ): Promise<Attachment> {
    const kind: AttachmentKind =
      file.type === "application/pdf" || /\.pdf$/i.test(file.name)
        ? "pdf"
        : file.type.startsWith("image/")
          ? "image"
          : file.type.startsWith("video/")
            ? "video"
            : "file";

    const runtimeId = await this.ensureSession();
    if (!runtimeId) throw new Error(messagesFor(this.locale).sessionNotReady);

    // Reading the file off disk is the only part of staging that can report
    // progress; the RPC itself is a single frame with no progress channel, so
    // that phase is announced as started and nothing more.
    onProgress?.({ phase: "reading", readProgress: 0 });
    const dataUrl = await file.dataUrl((fraction) => onProgress?.({ phase: "reading", readProgress: fraction }));
    onProgress?.({ phase: "uploading" });
    const params: Record<string, unknown> = { session_id: runtimeId };
    if (kind === "file" || kind === "video") {
      params.data_url = dataUrl;
      params.name = file.name;
    } else {
      params.content_base64 = dataUrl.replace(/^data:[^;]+;base64,/, "");
      params.filename = file.name;
    }

    const result = await this.rpc<{
      attached?: boolean;
      ref_text?: string;
      path?: string;
      name?: string;
    }>(attachMethodFor(kind), params);
    if (!result?.attached) throw new Error(messagesFor(this.locale).attachmentNotAccepted);

    return {
      id,
      kind,
      name: result.name || file.name,
      size: file.size,
      path: result.path,
      refText: result.ref_text,
      status: "ready",
    };
  }

  /** Path / `@`-reference completions for the composer. */
  async completePath(word: string): Promise<{ text: string; display: string; meta: string }[]> {
    const runtimeId = this.state.tabs.find((t) => t.key === this.state.activeKey)?.runtimeId;
    const result = await this.rpc<{ items: { text: string; display: string; meta: string }[] }>(
      "complete.path",
      { word, session_id: runtimeId ?? undefined },
    );
    return result.items ?? [];
  }

  /** Slash completions for a `/token`. */
  async completeSlash(text: string): Promise<{
    items: { text: string; display: string; meta: string; kind?: string }[];
    replace_from?: number;
  }> {
    const runtimeId = this.state.tabs.find((t) => t.key === this.state.activeKey)?.runtimeId;
    const result = await this.rpc<{
      items: { text: string; display: string; meta: string; kind?: string }[];
      replace_from?: number;
    }>("complete.slash", { text, session_id: runtimeId ?? undefined });
    return { items: result.items ?? [], replace_from: result.replace_from };
  }

  /** The full command catalog; fetched once and filtered locally for instant menus. */
  async commandsCatalog(): Promise<unknown> {
    return this.rpc("commands.catalog", {});
  }

  // ── resync ───────────────────────────────────────────────────────────────

  /** Re-read the focused session's durable transcript after a reconnect. */
  async resync(): Promise<void> {
    const key = this.state.activeKey;
    if (!key || this.resyncing) return;
    const tab = this.state.tabs.find((t) => t.key === key);
    const sessionId = tab?.runtimeId ?? tab?.storedId;
    if (!sessionId) return;
    this.resyncing = true;
    try {
      await this.client.ensureOpen();
      const result = await this.rpc<{ messages: Parameters<typeof replaceHistory>[2] }>("session.history", {
        session_id: sessionId,
      });
      this.setState(replaceHistory(this.state, key, result.messages ?? []));
    } catch {
      // Best effort: a failed resync leaves the streamed view in place.
    } finally {
      this.resyncing = false;
    }
  }

  // ── event intake ─────────────────────────────────────────────────────────

  private handleEvent(event: GatewayEvent): void {
    if (event.type === "gateway.ready") this.dedupe.setEpoch(this.client.epoch);
    // A withdrawal is a UI instruction, not a timeline item — but it still has to
    // reach the page, and a page between mounts has to hear it later. Handle it
    // before the reducer, which would drop a frame it has no case for anyway.
    if (isWithdrawalEvent(event.type)) {
      const withdrawals = withdrawalsFrom(event);
      if (!withdrawals.length) return;
      for (const withdrawal of withdrawals) {
        if (this.withdrawalSink) this.withdrawalSink(withdrawal);
        else this.pendingWithdrawals.push(withdrawal);
      }
      return;
    }
    // The store decides which timeline owns the event and drops what no tab
    // owns; this method only does the connection-level bookkeeping.
    const result = routeEvent(this.state, event, this.dedupe);
    if (result.applied && result.state !== this.state) {
      this.setState(result.state);
      this.announce(event, result.state);
    }
  }

  /**
   * Tell the page a turn ended, so it can decide whether to ring the desktop.
   *
   * The text is taken from the timeline rather than the frame: `message.complete`
   * often carries an empty `text` because the reply already streamed, and a
   * notification whose body is blank is worse than none.
   */
  private announce(event: GatewayEvent, state: MultiState): void {
    if (!this.noticeSink) return;
    if (event.type !== "message.complete" && event.type !== "error") return;
    const key = event.session_id
      ? (state.tabs.find((tab) => tab.runtimeId === event.session_id)?.key ?? null)
      : state.activeKey;
    if (!key) return;
    const timeline = state.sessions[key];
    if (!timeline) return;
    const p = event.payload ?? {};
    const textOf = (value: unknown): string => (typeof value === "string" ? value : "");
    let fallback = "";
    for (let i = timeline.items.length - 1; i >= 0; i -= 1) {
      const item = timeline.items[i];
      if (item?.kind === "assistant") {
        fallback = item.text;
        break;
      }
    }
    const error =
      event.type === "error"
        ? textOf(p.message) || "error"
        : textOf(p.error) || textOf(p.failure_reason) || undefined;
    this.noticeSink({
      kind: "complete",
      sessionKey: key,
      title: timeline.meta.title,
      text: textOf(p.text) || fallback,
      error,
    });
  }

  private handleServerRequest(request: ServerRequest): boolean {
    if (!HANDLED_REQUESTS.has(request.method)) return false;
    const sessionId = typeof request.params.session_id === "string" ? request.params.session_id : "";
    const card: ServerRequestCard = {
      id: request.id,
      method: request.method,
      params: request.params,
      sessionId,
      respond: request.respond,
      fail: request.fail,
    };
    // Announce before parking: a request that arrives while the page is unmounted
    // still needs the human, and that is exactly the case the window is not on.
    // The title names WHICH conversation is asking — with several sessions open
    // a bare "Hermes has a question" gives no way to tell them apart, and the
    // notification is the only thing on screen when the window is in the back.
    const owner = sessionId
      ? this.state.tabs.find((tab) => tab.runtimeId === sessionId)
      : undefined;
    this.noticeSink?.({
      kind: "request",
      method: request.method as "approval" | "clarify",
      params: request.params,
      requestId: request.id,
      sessionKey: sessionId,
      title: owner?.title ?? "",
      text: "",
    });
    if (!this.cardSink) {
      // Between mounts (the user switched dashboard tabs). Park it rather than
      // letting the channel fail it with -32601: this client IS going to answer.
      this.pendingCards.push(card);
      return true;
    }
    this.cardSink(card);
    return true;
  }

  answerRequest(card: ServerRequestCard, result: Record<string, unknown>): void {
    card.respond(result);
  }
}

/** Re-exported so the page can reduce a lone event without importing core. */
export { reduceEvent };
