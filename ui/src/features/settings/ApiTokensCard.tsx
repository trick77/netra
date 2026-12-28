// The read-only API tokens: list them, create one, revoke one.
//
// A token is for a script or an agent asking the hub what is wrong; docs/api.md
// describes what it opens. The hub stores only a hash, so the secret exists in
// this card's state and nowhere else: not in storage, not in the URL.
import { useEffect, useState, type FormEvent } from "react";

import { Button } from "../../ui/Button";
import { Card } from "../../ui/Card";
import { Input } from "../../ui/Control";
import { Segmented } from "../../ui/Segmented";
import { Table, type Column } from "../../ui/Table";
import { When } from "../../ui/When";
import { absolute, duration } from "../../lib/format";
import {
  createApiToken,
  deleteApiToken,
  errorText,
  getApiTokens,
  type ApiToken,
} from "../../lib/api";

const LIFETIMES = [
  { value: "30", label: "30 days", days: 30 },
  { value: "90", label: "90 days", days: 90 },
  { value: "never", label: "Never", days: 0 },
] as const;

type Lifetime = (typeof LIFETIMES)[number]["value"];

const DEFAULT_LIFETIME: Lifetime = "90";

// The hub's own limit (admin.MaxAPITokenName).
const MAX_NAME = 64;

/** The secret of the token created last. `id` ties it to its row, so revoking
 * that token takes the secret off the page too. */
type Minted = { id: number; name: string; secret: string };

function instantOf(iso: string | null): number | null {
  return iso === null ? null : Date.parse(iso);
}

/** The time left, the way `relative` words an age: that one reads "0 s ago"
 * for every future instant. */
function timeLeft(iso: string, now: Date = new Date()): string {
  const left = (Date.parse(iso) - now.getTime()) / 1000;
  return left <= 0 ? "expired" : `in ${duration(left)}`;
}

function Expires({ iso }: { iso: string | null }) {
  if (iso === null) return <When iso={null} never />;
  return (
    <span className="age" title={absolute(iso)}>
      {timeLeft(iso)}
    </span>
  );
}

/** The secret, once. Mounted per token (keyed by its id), so "Copied" never
 * carries over to the next one. */
function SecretBox({ minted }: { minted: Minted }) {
  const [copied, setCopied] = useState<"yes" | "failed" | null>(null);

  async function copy() {
    try {
      // Undefined outside a secure context, which lands in the catch as well.
      await navigator.clipboard.writeText(minted.secret);
      setCopied("yes");
    } catch {
      setCopied("failed");
    }
  }

  return (
    <div className="newtoken">
      <p className="note" role="status">
        <strong>Copy the token “{minted.name}” now.</strong> It is not shown
        again: the hub stores only a hash of it.
      </p>
      <pre className="cmd">{minted.secret}</pre>
      <div className="notifytest">
        <Button onClick={() => void copy()}>Copy</Button>
        <span className="note" role="status">
          {copied === "yes"
            ? "Copied"
            : copied === "failed"
              ? "Could not copy: select the token and copy it by hand."
              : ""}
        </span>
      </div>
    </div>
  );
}

/**
 * onError receives every failed call, so the screen can send a 401 (an
 * expired session) to the login page the way every other screen does; the
 * card still says what failed.
 */
export function ApiTokensCard({ onError }: { onError?: (e: Error) => void }) {
  const [tokens, setTokens] = useState<ApiToken[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [name, setName] = useState("");
  const [lifetime, setLifetime] = useState<Lifetime>(DEFAULT_LIFETIME);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [minted, setMinted] = useState<Minted | null>(null);

  // Two clicks, like the host table's Delete / Confirm delete.
  const [confirming, setConfirming] = useState<number | null>(null);
  const [revoking, setRevoking] = useState<number | null>(null);
  const [revokeError, setRevokeError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    getApiTokens().then(
      (t) => live && setTokens(t),
      (e: unknown) => {
        if (!live) return;
        setLoadError(errorText(e));
        if (e instanceof Error) onError?.(e);
      },
    );
    return () => {
      live = false;
    };
  }, [onError]);

  async function create(event: FormEvent) {
    event.preventDefault();
    const wanted = name.trim();
    if (wanted === "" || creating) return;
    setCreating(true);
    setCreateError(null);
    try {
      const days = LIFETIMES.find((l) => l.value === lifetime)!.days;
      const { token, secret } = await createApiToken(wanted, days);
      // Newest first, as the hub lists them.
      setTokens((all) => [token, ...(all ?? [])]);
      setMinted({ id: token.id, name: token.name, secret });
      setName("");
      // Back to the default: "Never" is chosen per token, not remembered.
      setLifetime(DEFAULT_LIFETIME);
    } catch (e) {
      setCreateError(errorText(e));
      if (e instanceof Error) onError?.(e);
    } finally {
      setCreating(false);
    }
  }

  async function revoke(token: ApiToken) {
    setRevoking(token.id);
    setRevokeError(null);
    try {
      await deleteApiToken(token.id);
      setTokens((all) => all?.filter((t) => t.id !== token.id) ?? null);
      setMinted((m) => (m?.id === token.id ? null : m));
    } catch (e) {
      setRevokeError(`${token.name} was not revoked: ${errorText(e)}`);
      if (e instanceof Error) onError?.(e);
    } finally {
      setRevoking(null);
      setConfirming(null);
    }
  }

  const columns: Column<ApiToken>[] = [
    {
      key: "name",
      header: "Name",
      cell: (t) => t.name,
      sortValue: (t) => t.name,
    },
    {
      key: "prefix",
      header: "Prefix",
      cell: (t) => <span className="mono">{t.prefix}…</span>,
    },
    {
      key: "created",
      header: "Created",
      cell: (t) => <When iso={t.created_at} />,
      sortValue: (t) => instantOf(t.created_at),
    },
    {
      key: "expires",
      header: "Expires",
      cell: (t) => <Expires iso={t.expires_at} />,
      sortValue: (t) => instantOf(t.expires_at),
    },
    {
      key: "last_used",
      header: "Last used",
      cell: (t) => <When iso={t.last_used_at} never />,
      sortValue: (t) => instantOf(t.last_used_at),
    },
    {
      key: "actions",
      header: "Actions",
      cell: (t) => {
        const asked = confirming === t.id;
        return (
          <div className="tokenactions">
            {/* One button in both steps, so the keyboard focus stays on it. */}
            <Button
              small
              variant={asked ? "danger" : undefined}
              busy={revoking === t.id}
              disabled={revoking !== null}
              aria-label={`${asked ? "Confirm revoke" : "Revoke"} ${t.name}`}
              onClick={() => (asked ? void revoke(t) : setConfirming(t.id))}
            >
              {asked ? "Confirm revoke" : "Revoke"}
            </Button>
            {asked && (
              <Button
                small
                disabled={revoking !== null}
                aria-label={`Cancel revoking ${t.name}`}
                onClick={() => setConfirming(null)}
              >
                Cancel
              </Button>
            )}
          </div>
        );
      },
    },
  ];

  return (
    <Card title="API tokens">
      <p className="note">
        For a script or an agent that reads this hub. A token only reads: GET on
        hosts, their inventory, events and conditions, as described in{" "}
        <code>docs/api.md</code>.
      </p>
      {loadError !== null ? (
        <p className="note" role="alert">
          The API tokens could not be read: {loadError}
        </p>
      ) : tokens === null ? (
        <p className="note">Reading the API tokens…</p>
      ) : (
        <>
          <form className="tokenform" onSubmit={(e) => void create(e)}>
            <div className="field">
              <label htmlFor="api-token-name">Name</label>
              <Input
                id="api-token-name"
                value={name}
                required
                maxLength={MAX_NAME}
                autoComplete="off"
                onChange={(e) => setName(e.target.value)}
              />
            </div>
            <fieldset className="setting">
              <legend>Lifetime</legend>
              <Segmented
                options={LIFETIMES.map(({ value, label }) => ({
                  value,
                  label,
                }))}
                value={lifetime}
                onChange={setLifetime}
              />
            </fieldset>
            <Button
              type="submit"
              variant="primary"
              busy={creating}
              disabled={name.trim() === ""}
            >
              Create
            </Button>
          </form>
          {createError !== null && (
            <p className="note" role="alert">
              The token was not created: {createError}
            </p>
          )}
          {minted !== null && <SecretBox key={minted.id} minted={minted} />}
          {revokeError !== null && (
            <p className="note" role="alert">
              {revokeError}
            </p>
          )}
          {tokens.length === 0 ? (
            <p className="note">No API tokens yet.</p>
          ) : (
            <Table columns={columns} rows={tokens} rowKey={(t) => t.id} />
          )}
        </>
      )}
    </Card>
  );
}
