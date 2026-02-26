"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";

interface ClaudeAuthTerminalProps {
  projectId: string;
}

interface StartSessionResponse {
  terminalSessionId: string;
  recovered?: boolean;
}

interface StreamEvent {
  type: "output" | "exit" | "status";
  data?: string;
  exitCode?: number | null;
  message?: string;
  status?: string;
}

interface VerifyResponsePayload {
  error_description?: string;
  debug?: {
    probe?: {
      reason?: string;
      exitCode?: number | null;
      signal?: string | null;
      timedOut?: boolean;
      errorCode?: string;
      parsed?: { loggedIn?: boolean; authMethod?: string; apiProvider?: string };
      stdout?: string;
      stderr?: string;
    };
    terminal?: {
      source?: string;
      session?: {
        terminalSessionId?: string;
        status?: string;
      };
      historyTail?: Array<{ at: string; type: string; detail: string }>;
      outputTail?: string[];
      metrics?: {
        outputEvents?: number;
        inputEvents?: number;
        msSinceLastOutput?: number;
        inputsSinceLastOutput?: number;
      };
    };
    runtime?: {
      claudeVersion?: string | null;
      claudeVersionExitCode?: number | null;
    };
  };
}

const AUTH_URL_PATTERN = /(https:\/\/claude\.ai\/oauth\/authorize\?[^\s]+)/g;

function extractLatestAuthUrl(chunk: string): string | null {
  const matches = chunk.match(AUTH_URL_PATTERN);
  if (!matches?.length) {
    return null;
  }
  return matches[matches.length - 1] || null;
}

function normalizeAuthorizationCode(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return "";
  }

  const firstToken = trimmed.split(/\s+/)[0] || "";
  if (!firstToken) {
    return "";
  }

  try {
    const parsed = new URL(firstToken);
    const queryCode = parsed.searchParams.get("code")?.trim();
    const queryState = parsed.searchParams.get("state")?.trim();
    if (queryCode && queryState) {
      return `${queryCode}#${queryState}`;
    }
    if (queryCode) {
      return queryCode;
    }
    const hash = parsed.hash.startsWith("#") ? parsed.hash.slice(1) : parsed.hash;
    if (hash) {
      const hashParams = new URLSearchParams(hash);
      const hashCode = hashParams.get("code")?.trim();
      const hashState = hashParams.get("state")?.trim();
      if (hashCode && hashState) {
        return `${hashCode}#${hashState}`;
      }
      if (hashCode) {
        return hashCode;
      }
      const hashToken = hash.split(/[&#?]/)[0]?.trim();
      if (hashToken) {
        return hashToken;
      }
    }
  } catch {
    // Not a URL; continue with token normalization.
  }

  if (firstToken.includes("#")) {
    return firstToken;
  }
  const querySplit = firstToken.split("?")[0]?.trim();
  if (!querySplit) {
    return "";
  }
  return querySplit;
}

export function ClaudeAuthTerminal({ projectId }: ClaudeAuthTerminalProps) {
  const router = useRouter();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const sourceRef = useRef<EventSource | null>(null);
  const sessionIdRef = useRef<string>("");
  const [loading, setLoading] = useState(true);
  const [terminalError, setTerminalError] = useState<string>("");
  const [debugHint, setDebugHint] = useState<string>("");
  const [verifying, setVerifying] = useState(false);
  const [latestAuthUrl, setLatestAuthUrl] = useState("");
  const [clipboardMessage, setClipboardMessage] = useState("");
  const [authCodeDraft, setAuthCodeDraft] = useState("");
  const [codeSubmitPending, setCodeSubmitPending] = useState(false);
  const [refreshingLogin, setRefreshingLogin] = useState(false);

  const ensureTerminal = useCallback(() => {
    if (terminalRef.current) {
      return terminalRef.current;
    }

    const term = new Terminal({
      convertEol: true,
      cursorBlink: true,
      fontFamily: "JetBrains Mono, monospace",
      fontSize: 13,
      theme: {
        background: "#000000",
        foreground: "#F5F5F5",
        cursor: "#34D399",
        selectionBackground: "#155E75"
      }
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    terminalRef.current = term;
    fitRef.current = fit;
    return term;
  }, []);

  const postJson = useCallback(async (path: string, payload: Record<string, unknown>) => {
    const response = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    return response;
  }, []);

  const requestVerify = useCallback(async () => {
    return fetch(`/api/projects/${projectId}/claude-login/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        terminalSessionId: sessionIdRef.current || undefined
      })
    });
  }, [projectId]);

  const fetchDebugSnapshot = useCallback(
    async (label: string) => {
      const terminalSessionId = sessionIdRef.current;
      const query = terminalSessionId ? `?terminalSessionId=${encodeURIComponent(terminalSessionId)}` : "";
      const response = await fetch(`/api/projects/${projectId}/claude-login/debug${query}`);
      if (!response.ok) {
        return null;
      }
      const payload = (await response.json().catch(() => null)) as unknown;
      // Intentionally visible in console for support diagnostics.
      // eslint-disable-next-line no-console
      console.error(`Claude login ${label} debug snapshot`, payload);
      return payload;
    },
    [projectId]
  );

  useEffect(() => {
    const host = hostRef.current;
    if (!host) {
      return;
    }

    let isMounted = true;
    const term = ensureTerminal();
    term.open(host);
    term.focus();
    fitRef.current?.fit();
    term.writeln("Starting Claude login terminal...\r\n");
    term.attachCustomKeyEventHandler((event) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "c") {
        const selection = term.getSelection();
        if (selection) {
          event.preventDefault();
          void navigator.clipboard.writeText(selection);
          setClipboardMessage("Copied selected terminal text.");
          return false;
        }
      }
      return true;
    });

    const sendResize = async () => {
      const terminalSessionId = sessionIdRef.current;
      if (!terminalSessionId || !term.cols || !term.rows) {
        return;
      }
      await postJson(`/api/projects/${projectId}/claude-login/resize`, {
        terminalSessionId,
        cols: term.cols,
        rows: term.rows
      });
    };

    const onWindowResize = () => {
      fitRef.current?.fit();
      void sendResize();
    };
    window.addEventListener("resize", onWindowResize);

    const disposable = term.onData((data) => {
      const terminalSessionId = sessionIdRef.current;
      if (!terminalSessionId) {
        return;
      }
      void postJson(`/api/projects/${projectId}/claude-login/input`, {
        terminalSessionId,
        data
      });
    });

    const boot = async () => {
      try {
        const startResponse = await postJson(`/api/projects/${projectId}/claude-login/session`, {
          cols: term.cols || 120,
          rows: term.rows || 32,
          forceNew: true
        });
        if (!startResponse.ok) {
          const body = (await startResponse.json().catch(() => ({}))) as { error_description?: string };
          throw new Error(body.error_description || "Failed to start terminal session.");
        }
        const startPayload = (await startResponse.json()) as StartSessionResponse;
        sessionIdRef.current = startPayload.terminalSessionId;

        const source = new EventSource(
          `/api/projects/${projectId}/claude-login/stream?terminalSessionId=${encodeURIComponent(startPayload.terminalSessionId)}`
        );
        sourceRef.current = source;
        source.onmessage = (message) => {
          let frame: StreamEvent;
          try {
            frame = JSON.parse(message.data) as StreamEvent;
          } catch {
            return;
          }
          if (frame.type === "output" && frame.data) {
            term.write(frame.data);
            const authUrl = extractLatestAuthUrl(frame.data);
            if (authUrl) {
              setLatestAuthUrl(authUrl);
              setClipboardMessage("");
            }
            return;
          }
          if (frame.type === "exit") {
            term.writeln(`\r\n\r\nTerminal exited (code: ${String(frame.exitCode ?? "null")}).`);
            return;
          }
          if (frame.type === "status" && frame.message) {
            term.writeln(`\r\n${frame.message}`);
          }
        };
        source.onerror = () => {
          if (!isMounted) {
            return;
          }
          setTerminalError("Terminal stream disconnected. Reload to reconnect.");
        };
        term.focus();
        await sendResize();
      } catch (error) {
        if (!isMounted) {
          return;
        }
        const message = error instanceof Error ? error.message : "Failed to initialize terminal.";
        setTerminalError(message);
      } finally {
        if (isMounted) {
          setLoading(false);
        }
      }
    };

    void boot();

    return () => {
      isMounted = false;
      window.removeEventListener("resize", onWindowResize);
      disposable.dispose();
      sourceRef.current?.close();
      // Keep terminal session alive on page transitions so OAuth handoff can complete.
      term.dispose();
      terminalRef.current = null;
      fitRef.current = null;
      sourceRef.current = null;
      sessionIdRef.current = "";
    };
  }, [ensureTerminal, postJson, projectId]);

  const onVerify = useCallback(async () => {
    setVerifying(true);
    setTerminalError("");
    setDebugHint("");
    try {
      const response = await requestVerify();
      const body = (await response.json().catch(() => ({}))) as VerifyResponsePayload;
      if (!response.ok) {
        const metrics = body.debug?.terminal?.metrics;
        if (body.debug?.probe) {
          setDebugHint(
            `Verify reason: ${body.debug.probe.reason || "unknown"} (exit ${String(body.debug.probe.exitCode ?? "null")})`
          );
        }
        if (metrics && typeof metrics.msSinceLastOutput === "number") {
          setDebugHint(
            `Verify reason: ${body.debug?.probe?.reason || "unknown"} (exit ${String(body.debug?.probe?.exitCode ?? "null")}) • ${metrics.msSinceLastOutput}ms since output • inputs since last output: ${String(metrics.inputsSinceLastOutput ?? 0)}`
          );
        }
        if (body.debug) {
          // Intentionally visible in console for support diagnostics.
          // eslint-disable-next-line no-console
          console.error("Claude login verify debug", body.debug);
        }
        await fetchDebugSnapshot("verify-failed");
        throw new Error(body.error_description || "Claude login verification failed.");
      }
      if (sessionIdRef.current) {
        await postJson(`/api/projects/${projectId}/claude-login/session/end`, {
          terminalSessionId: sessionIdRef.current
        });
      }
      router.push(`/projects/${projectId}?modal=settings&saved=claude_login`);
      router.refresh();
    } catch (error) {
      const message = error instanceof Error ? error.message : "Claude login verification failed.";
      setTerminalError(message);
    } finally {
      setVerifying(false);
    }
  }, [fetchDebugSnapshot, postJson, projectId, requestVerify, router]);

  const sendTerminalInput = useCallback(
    async (data: string) => {
      const terminalSessionId = sessionIdRef.current;
      if (!terminalSessionId) {
        setTerminalError("Terminal session is not ready.");
        return false;
      }
      const response = await postJson(`/api/projects/${projectId}/claude-login/input`, {
        terminalSessionId,
        data
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as { error_description?: string };
        setTerminalError(body.error_description || "Failed to send input to Claude terminal.");
        return false;
      }
      return true;
    },
    [postJson, projectId]
  );

  const onSubmitAuthCode = async () => {
    const code = normalizeAuthorizationCode(authCodeDraft);
    if (!code) {
      setTerminalError("Enter a valid authorization code.");
      return;
    }
    if (code !== authCodeDraft.trim()) {
      setClipboardMessage("Detected extra URL/state text and extracted the authorization code.");
    }
    setCodeSubmitPending(true);
    const ok = await sendTerminalInput(`${code}\r`);
    if (ok) {
      await new Promise((resolve) => setTimeout(resolve, 120));
      await sendTerminalInput("\r");
      setAuthCodeDraft("");
      setClipboardMessage("Authorization code submitted to terminal.");
      terminalRef.current?.write("\r\n[Authorization code submitted]\r\n");
      terminalRef.current?.focus();

      for (let attempt = 0; attempt < 20; attempt += 1) {
        const response = await requestVerify();
        const body = (await response.json().catch(() => ({}))) as VerifyResponsePayload;
        if (response.ok) {
          setClipboardMessage("Claude authentication detected. Click \"I've Signed In\".");
          setDebugHint("");
          setCodeSubmitPending(false);
          return;
        }
        if (attempt === 19 && body.debug) {
          if (body.debug.probe) {
            setDebugHint(
              `Polling reason: ${body.debug.probe.reason || "unknown"} (exit ${String(body.debug.probe.exitCode ?? "null")})`
            );
          }
          // Intentionally visible in console for support diagnostics.
          // eslint-disable-next-line no-console
          console.error("Claude login polling debug", body.debug);
        }
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      await fetchDebugSnapshot("polling-timeout");
      setClipboardMessage("Code submitted, but Claude auth is not active yet. If needed, submit again.");
    }
    setCodeSubmitPending(false);
  };

  const onSendEnter = async () => {
    const ok = await sendTerminalInput("\r");
    if (ok) {
      terminalRef.current?.focus();
    }
  };

  const onCopyAuthUrl = async () => {
    if (!latestAuthUrl) {
      return;
    }
    await navigator.clipboard.writeText(latestAuthUrl);
    setClipboardMessage("OAuth URL copied.");
  };

  const onStartFreshLogin = async () => {
    setRefreshingLogin(true);
    setTerminalError("");
    try {
      const response = await postJson(`/api/projects/${projectId}/claude-login/session`, {
        forceNew: true
      });
      if (!response.ok) {
        throw new Error("refresh_failed");
      }
      window.location.reload();
    } catch {
      setTerminalError("Unable to start a fresh Claude login session.");
      setRefreshingLogin(false);
    }
  };

  const onPullDebugSnapshot = async () => {
    await fetchDebugSnapshot("manual");
    setClipboardMessage("Debug snapshot sent to browser console.");
  };

  return (
    <div className="space-y-4">
      <div className="rf-panel p-4">
        <p className="text-xs uppercase tracking-wider text-accent">Project-scoped Claude Max Login</p>
        <p className="mt-2 text-sm text-muted">
          This terminal runs as the project session user. Complete <code>claude setup-token</code> here, then confirm below.
        </p>
        <p className="mt-1 text-xs text-muted">Tip: select terminal text before pressing Ctrl/Cmd+C to avoid interrupting the CLI.</p>
      </div>

      {latestAuthUrl ? (
        <div className="rf-panel space-y-3 p-4">
          <p className="text-xs uppercase tracking-wider text-accent">Claude OAuth URL</p>
          <p className="overflow-x-auto border border-border bg-black px-3 py-2 text-xs text-muted">{latestAuthUrl}</p>
          <div className="flex flex-wrap gap-2">
            <a href={latestAuthUrl} target="_blank" rel="noreferrer" className="rf-button-secondary">
              Open OAuth URL
            </a>
            <button type="button" className="rf-button-secondary" onClick={onCopyAuthUrl}>
              Copy OAuth URL
            </button>
            <button type="button" className="rf-button-secondary" onClick={onStartFreshLogin} disabled={refreshingLogin}>
              {refreshingLogin ? "Refreshing..." : "Start Fresh Login URL"}
            </button>
          </div>
          {clipboardMessage ? <p className="text-xs text-success">{clipboardMessage}</p> : null}
        </div>
      ) : null}

      <div className="rf-panel p-0">
        <div ref={hostRef} className="h-[65vh] min-h-[420px] w-full bg-black p-3" onClick={() => terminalRef.current?.focus()} />
      </div>

      {loading ? <p className="text-xs uppercase tracking-wider text-muted">Connecting terminal...</p> : null}
      {terminalError ? <p className="border border-danger bg-danger/10 px-3 py-2 text-sm text-danger">{terminalError}</p> : null}
      {debugHint ? <p className="border border-warning bg-warning/10 px-3 py-2 text-xs text-warning">{debugHint}</p> : null}

      <div className="rf-panel space-y-3 p-4">
        <p className="text-xs uppercase tracking-wider text-accent">Complete Authorization</p>
        <p className="text-xs text-muted">Paste the one-time code (include the <code>#state</code> suffix if provided) and submit it to the terminal.</p>
        <div className="flex flex-wrap gap-2">
          <input
            value={authCodeDraft}
            onChange={(event) => setAuthCodeDraft(event.target.value)}
            placeholder="Paste authorization code"
            className="rf-input min-w-[260px] flex-1"
          />
          <button
            type="button"
            className="rf-button-secondary"
            onClick={onSubmitAuthCode}
            disabled={!authCodeDraft.trim() || codeSubmitPending}
          >
            {codeSubmitPending ? "Sending..." : "Send Code"}
          </button>
          <button type="button" className="rf-button-secondary" onClick={onSendEnter}>
            Send Enter
          </button>
          <button type="button" className="rf-button-secondary" onClick={() => terminalRef.current?.focus()}>
            Focus Terminal
          </button>
          <button type="button" className="rf-button-secondary" onClick={onPullDebugSnapshot}>
            Capture Debug Snapshot
          </button>
        </div>
      </div>

      <div className="sticky bottom-0 z-10 flex justify-end border border-border bg-panel p-3">
        <button type="button" className="rf-button-primary" disabled={loading || verifying} onClick={onVerify}>
          {verifying ? "Verifying..." : "I've Signed In"}
        </button>
      </div>
    </div>
  );
}
