import { useCallback, useEffect, useState } from "react";
import { ServerConnection } from "iconoir-react";
import { Button } from "../../ui/Button";
import { Card } from "../../ui/Card";
import { Input } from "../../ui/Control";
import { EmptyState } from "../../ui/EmptyState";
import { Table, type Column } from "../../ui/Table";
import { When } from "../../ui/When";
import { MuteList } from "./MuteList";
import {
  createHost,
  deleteHost,
  getHosts,
  renameHost,
  rotateHostToken,
  setHostIntermittent,
  type Host,
  getConfig,
} from "../../lib/api";

/**
 * Where setup-agent.sh actually lives, mirroring setupScriptURL in
 * internal/hub/httpapi/ui.go -- and deliberately NOT derived from the hub's
 * own origin. The hub serves no /setup-agent.sh: on loopback that path falls
 * through to the UI mount and 303s to the login page, which `curl -fsSL`
 * follows to a 200, so -f never trips and an HTML page is piped to sh.
 */
export const SETUP_SCRIPT_URL =
  "https://raw.githubusercontent.com/trick77/netra/master/setup-agent.sh";

/**
 * Shown in the Hub URL field's `placeholder` attribute and NOWHERE else. The
 * browser reaches this hub on loopback, so nothing this page can observe
 * reveals the address AGENTS use -- and a plausible-looking wrong value is
 * worse than an obvious gap, because the command it renders sends an agent
 * token to whoever owns that name.
 *
 * It used to seed the field as a real value, which made that gap look filled:
 * the page rendered a complete, runnable, wrong command. As a `placeholder`
 * attribute it is greyed, never submitted, and gone the moment the operator
 * types -- an example the DOM itself refuses to treat as a value.
 * The hub URL lives server-side; getConfig() is the only source of a real one.
 */
export const HUB_URL_EXAMPLE = "https://netra.example.com";

/** A token that exists in this component's state and nowhere else. */
type Minted = {
  // The id, so a rename while the panel is open can follow it.
  hostId: number;
  hostname: string;
  token: string;
  rotated: boolean;
};

function setupCommand(hubURL: string, token: string): string {
  // setup-agent.sh accepts --token, so the operator copies one line instead of
  // transcribing a secret into a flag by hand. Byte-identical to the command
  // token.gohtml renders, so the two UIs cannot drift apart.
  return `curl -fsSL ${SETUP_SCRIPT_URL} | sh -s -- \\\n  --hub-url ${hubURL} --token ${token}`;
}

function message(err: unknown): string {
  // ApiError.message is the hub's own `error` field -- "a host with that name
  // already exists" is the operator's mistake to fix, and they can only fix it
  // if the page says which one it was.
  return err instanceof Error ? err.message : "Something went wrong.";
}

/**
 * The token panel. Shown exactly once per mint, and dismissing it is final:
 * the hub stores only a SHA-256 hash (internal/hub/admin), so there is no
 * endpoint that could hand the token back. A UI that loses it can only
 * rotate, never recover -- which is why nothing here writes it to storage,
 * the URL or a log.
 */
function TokenPanel({
  minted,
  hubURL,
  onHubURLChange,
  onDismiss,
}: {
  minted: Minted;
  hubURL: string;
  onHubURLChange: (value: string) => void;
  onDismiss: () => void;
}) {
  return (
    <Card title={minted.hostname}>
      <p className="note" role="status">
        <strong>This token is shown once.</strong> It is stored only as a
        SHA-256 hash, so it cannot be displayed again. If you lose it, rotate
        the host to mint a new one.
        {minted.rotated
          ? " The previous token stopped working the moment this one was minted."
          : ""}
      </p>

      <h4>Token</h4>
      <pre className="cmd">{minted.token}</pre>

      <h4>Install the agent</h4>
      <div className="field">
        <label htmlFor="hub-url">Hub URL</label>
        <Input
          id="hub-url"
          value={hubURL}
          placeholder={HUB_URL_EXAMPLE}
          onChange={(e) => onHubURLChange(e.target.value)}
        />
      </div>

      {hubURL === "" ? (
        // No command at all until there is a hub URL to put in it. A command
        // that is correct except for its hostname is the worst of the three
        // states: it copies, it runs, it succeeds -- and it posts that host's
        // metrics to a stranger. An empty field is a gap the operator closes;
        // a filled-in guess is one they never know is there.
        <p className="note">
          <strong>Set the hub URL to get the install command.</strong> It is the
          address agents reach this hub on, which is not the address your
          browser is using -- you are on loopback. Set <code>PUBLIC_FQDN</code>{" "}
          in the hub&apos;s <code>.env</code> to have it filled in here
          automatically.
        </p>
      ) : (
        <>
          <p>
            Run this on <code>{minted.hostname}</code>:
          </p>
          <pre className="cmd" data-testid="setup-command">
            {setupCommand(hubURL, minted.token)}
          </pre>
        </>
      )}

      <Button variant="primary" onClick={onDismiss}>
        Done
      </Button>
    </Card>
  );
}

/** A rename in progress: which host, and what the field holds right now. */
type Renaming = { id: number; value: string };

/**
 * The host list's columns.
 *
 * Named `hostColumns` like the fleet's, and deliberately not shared with it:
 * that one is a monitoring row -- charts, meters, a status rail -- and this
 * one is a registry row with a token to rotate. They answer different
 * questions about the same machine.
 *
 * Bundled into one options object rather than positional parameters, which
 * past two or three is a call nobody can read at the call site.
 */
function hostColumns({
  rotating,
  confirming,
  renaming,
  savingName,
  savingFlag,
  onRotate,
  onDelete,
  onRename,
  onCancelRename,
  onIntermittent,
  setConfirming,
  setRenaming,
}: {
  rotating: number | null;
  confirming: number | null;
  renaming: Renaming | null;
  savingName: boolean;
  savingFlag: boolean;
  onRotate: (host: Host) => Promise<void>;
  onDelete: (host: Host) => Promise<void>;
  onRename: () => Promise<void>;
  onCancelRename: () => void;
  onIntermittent: (host: Host, intermittent: boolean) => Promise<void>;
  setConfirming: (id: number | null) => void;
  setRenaming: (renaming: Renaming | null) => void;
}): Column<Host>[] {
  return [
    {
      key: "hostname",
      header: "Host",
      cell: (host) =>
        renaming?.id === host.id ? (
          <Input
            aria-label={`New name for ${host.hostname}`}
            value={renaming.value}
            onChange={(e) =>
              setRenaming({ id: host.id, value: e.target.value })
            }
            onKeyDown={(e) => {
              if (e.key === "Enter" && renaming.value.trim() !== "") {
                void onRename();
              } else if (e.key === "Escape") {
                onCancelRename();
              }
            }}
            autoFocus
          />
        ) : (
          host.hostname
        ),
      sortValue: (host) => host.hostname,
    },
    {
      key: "last_seen",
      header: "Last seen",
      /* A host with a token but no agent yet has never reported, which is a
         different fact from "the age is unknown" -- and on this page it is
         the expected state right after creation. `When` prints the word,
         and prints the age the way the fleet list does. */
      cell: (host) => <When iso={host.last_seen} never />,
      // The instant, not the "3 minutes ago" the cell prints. A host that has
      // never reported is the unknown Table sorts last, which is where a row
      // waiting for its agent belongs at either end of this column.
      sortValue: (host) =>
        host.last_seen === null ? null : Date.parse(host.last_seen),
    },
    {
      key: "actions",
      header: "Actions",
      cell: (host) =>
        renaming?.id === host.id ? (
          <div className="toolbar">
            <Button
              small
              variant="primary"
              busy={savingName}
              disabled={renaming.value.trim() === ""}
              onClick={() => void onRename()}
            >
              Save
            </Button>
            <Button small disabled={savingName} onClick={onCancelRename}>
              Cancel
            </Button>
          </div>
        ) : (
          <div className="toolbar">
            <Button
              small
              disabled={renaming !== null}
              onClick={() => {
                setConfirming(null);
                setRenaming({ id: host.id, value: host.hostname });
              }}
            >
              Rename
            </Button>
            <Button
              small
              busy={rotating === host.id}
              disabled={rotating !== null}
              onClick={() => void onRotate(host)}
            >
              Rotate token
            </Button>
            {confirming === host.id ? (
              <Button
                small
                variant="danger"
                onClick={() => void onDelete(host)}
              >
                Confirm delete
              </Button>
            ) : (
              <Button small onClick={() => setConfirming(host.id)}>
                Delete
              </Button>
            )}
            <label
              className="sortpick"
              title="Being off is expected of this host: it raises no alert and shows as off instead of offline."
            >
              <input
                type="checkbox"
                aria-label={`Not always on: ${host.hostname}`}
                checked={host.intermittent ?? false}
                disabled={savingFlag}
                onChange={(e) => void onIntermittent(host, e.target.checked)}
              />
              Not always on
            </label>
          </div>
        ),
    },
  ];
}

export function HostAdminPage() {
  const [hosts, setHosts] = useState<Host[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const [creating, setCreating] = useState(false);
  const [hostname, setHostname] = useState("");
  const [busy, setBusy] = useState(false);
  // The host whose token is being rotated right now, or null. Per-host
  // rather than a flag, so the button that is working is the one that says
  // so.
  const [rotating, setRotating] = useState<number | null>(null);

  const [minted, setMinted] = useState<Minted | null>(null);
  // The hub's own URL (https://<PUBLIC_FQDN>), read once at mount and then left alone. Held
  // apart from the editable field below because dismissing a token panel has
  // to restore it: the effect that reads it runs once, so overwriting this
  // with a constant on dismiss threw the configured value away for the rest
  // of the session and made the operator retype it on every later mint.
  const [configuredHubURL, setConfiguredHubURL] = useState("");
  // What the field shows: the configured value when there is one, "" when
  // there is not. Empty renders no install command at all rather than a
  // runnable command with a stranger's hostname in it.
  const [hubURL, setHubURL] = useState("");
  // Delete is two-click rather than window.confirm: a native dialog is not
  // stylable, not testable, and easy to dismiss by reflex on the wrong row.
  const [confirming, setConfirming] = useState<number | null>(null);
  const [renaming, setRenaming] = useState<Renaming | null>(null);
  const [savingName, setSavingName] = useState(false);
  const [savingFlag, setSavingFlag] = useState(false);
  // Counts host deletes and renames, so the mute list below re-reads after
  // each: it shows the hostname too.
  const [hostEdits, setHostEdits] = useState(0);

  const refresh = useCallback(
    () =>
      getHosts().then(
        (next) => {
          setHosts(next);
          setLoadError(null);
          // A row that is gone (deleted elsewhere) takes its open rename or
          // delete confirmation with it; left set, a vanished rename would
          // disable every Rename button with no Cancel anywhere to clear it.
          const present = (id: number) => next.some((h) => h.id === id);
          setRenaming((r) => (r !== null && present(r.id) ? r : null));
          setConfirming((c) => (c !== null && present(c) ? c : null));
        },
        (err: unknown) => {
          // hosts stays null so the empty state -- which is the onboarding, and
          // reads as "this hub is new" -- never stands in for a failed read.
          setLoadError(message(err));
        },
      ),
    [],
  );

  useEffect(() => {
    void refresh();
    // An unset PUBLIC_FQDN comes back as "" and the field stays empty --
    // a guess would be worse than an obvious gap, because a wrong hostname
    // in that command sends an agent token to whoever owns the name.
    getConfig()
      .then(({ hub_url }) => {
        if (hub_url !== "") {
          setConfiguredHubURL(hub_url);
          setHubURL(hub_url);
        }
      })
      .catch(() => {
        // The field stays empty and says why, and it is editable -- a failed
        // config read costs the convenience, not the ability to install.
      });
  }, [refresh]);

  async function onCreate() {
    setBusy(true);
    setFormError(null);
    try {
      const created = await createHost(hostname.trim());
      setMinted({
        hostId: created.id,
        hostname: created.hostname,
        token: created.token,
        rotated: false,
      });
      setCreating(false);
      setHostname("");
      await refresh();
    } catch (err) {
      setFormError(message(err));
    } finally {
      setBusy(false);
    }
  }

  // Guarded against a second click while the first is in flight, and this is
  // not cosmetic: two rotations mint two tokens, the hub keeps only the
  // hash of the newer one, and the display shows whichever answers last. The
  // first token is then unusable and unrecoverable, and the agent holding
  // the pre-rotation token is locked out with nothing on screen saying why.
  async function onRotate(host: Host) {
    if (rotating !== null) return;
    setFormError(null);
    setRotating(host.id);
    try {
      const { token } = await rotateHostToken(host.id);
      setMinted({
        hostId: host.id,
        hostname: host.hostname,
        token,
        rotated: true,
      });
    } catch (err) {
      setFormError(message(err));
    } finally {
      setRotating(null);
    }
  }

  async function onRename() {
    if (renaming === null || savingName) return;
    setFormError(null);
    setSavingName(true);
    const { id } = renaming;
    try {
      const { hostname } = await renameHost(id, renaming.value.trim());
      setRenaming(null);
      // An open token panel names the host in its "Run this on" line.
      setMinted((m) =>
        m !== null && m.hostId === id ? { ...m, hostname } : m,
      );
      setHostEdits((n) => n + 1);
      await refresh();
    } catch (err) {
      // The field stays open with the operator's value, so a taken name is
      // corrected in place rather than retyped.
      setFormError(message(err));
    } finally {
      setSavingName(false);
    }
  }

  // Locked while a save is in flight: closing the field then would drop the
  // operator's value just before a 409 asks them to correct it.
  function onCancelRename() {
    if (savingName) return;
    setRenaming(null);
    setFormError(null);
  }

  async function onIntermittent(host: Host, wanted: boolean) {
    setFormError(null);
    setSavingFlag(true);
    try {
      // What the hub stored, not what was clicked: a refused change leaves the
      // box as it was.
      const { intermittent } = await setHostIntermittent(host.id, wanted);
      setHosts(
        (all) =>
          all?.map((h) => (h.id === host.id ? { ...h, intermittent } : h)) ??
          null,
      );
    } catch (err) {
      setFormError(message(err));
    } finally {
      setSavingFlag(false);
    }
  }

  async function onDelete(host: Host) {
    setFormError(null);
    setConfirming(null);
    try {
      await deleteHost(host.id);
      setHostEdits((n) => n + 1);
      await refresh();
    } catch (err) {
      setFormError(message(err));
    }
  }

  return (
    <>
      <h1 className="sr-only">Agents</h1>
      {loadError ? (
        <p className="error" role="alert">
          {loadError}
        </p>
      ) : null}
      {formError ? (
        <p className="error" role="alert">
          {formError}
        </p>
      ) : null}

      {minted ? (
        <TokenPanel
          minted={minted}
          hubURL={hubURL}
          onHubURLChange={setHubURL}
          onDismiss={() => {
            // Dropping the state is the whole dismissal: there is no copy
            // anywhere else to clear.
            setMinted(null);
            // Back to what the hub is configured with, NOT to a constant. Any
            // edit the operator made applied to this one install command and
            // should not outlive it; the configured value should outlive
            // every one of them.
            setHubURL(configuredHubURL);
          }}
        />
      ) : null}

      {creating ? (
        <Card title="New host">
          <div className="field">
            <label htmlFor="new-hostname">Hostname</label>
            <Input
              id="new-hostname"
              value={hostname}
              onChange={(e) => setHostname(e.target.value)}
              autoFocus
            />
          </div>

          <div className="toolbar">
            <Button
              variant="primary"
              busy={busy}
              disabled={hostname.trim() === ""}
              onClick={() => void onCreate()}
            >
              Create host
            </Button>
            <Button onClick={() => setCreating(false)}>Cancel</Button>
          </div>
        </Card>
      ) : null}

      {hosts !== null && hosts.length === 0 && !creating ? (
        <EmptyState
          icon={ServerConnection}
          title="No hosts yet"
          body="Create a host to mint its agent token. The token is shown once, together with the command that installs the agent."
          action={
            <Button variant="primary" onClick={() => setCreating(true)}>
              Add the first host
            </Button>
          }
        />
      ) : null}

      {hosts !== null && hosts.length > 0 ? (
        <>
          {!creating ? (
            <div className="toolbar">
              <Button variant="primary" onClick={() => setCreating(true)}>
                Add host
              </Button>
            </div>
          ) : null}

          {/* The shared Table rather than hand-rolled markup: hand-rolling it
              also hand-rolls away the sorting. */}
          <Table
            columns={hostColumns({
              rotating,
              confirming,
              renaming,
              savingName,
              savingFlag,
              onRotate,
              onDelete,
              onRename,
              onCancelRename,
              onIntermittent,
              setConfirming,
              setRenaming,
            })}
            rows={hosts}
            rowKey={(host) => host.id}
          />
          {/* Re-read on every delete above: it takes that host's mutes with
              it, and the list should not offer an Unmute that can only
              answer 404. And on every rename, which changes the name the
              list shows. */}
          <MuteList version={hostEdits} />
        </>
      ) : null}
    </>
  );
}
