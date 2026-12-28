import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import type { ApiToken } from "../../lib/api";
import { ApiTokensCard } from "./ApiTokensCard";

const DAY = 86_400_000;
const PATH = "/api/v1/settings/tokens";

function ago(ms: number): string {
  return new Date(Date.now() - ms).toISOString();
}

function token(over: Partial<ApiToken> = {}): ApiToken {
  return {
    id: 1,
    name: "claude",
    prefix: "api_a1b2",
    created_at: ago(2 * DAY),
    expires_at: null,
    last_used_at: null,
    ...over,
  };
}

function answer(status: number, body?: unknown): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

// fetch rather than lib/api is the fake: what the hub is asked, path and body,
// is part of what this card has to get right.
const hub = vi.fn<(method: string, path: string, body: unknown) => Response>();

beforeEach(() => {
  hub.mockReset();
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) =>
    hub(
      init?.method ?? "GET",
      path,
      typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    ),
  );
});
afterEach(() => vi.unstubAllGlobals());

/** A hub with these tokens; `routes` answers anything but the list. */
function serve(
  tokens: ApiToken[],
  routes: Record<string, () => Response> = {},
) {
  hub.mockImplementation((method, path) => {
    const route = routes[`${method} ${path}`];
    if (route) return route();
    if (method === "GET" && path === PATH) return answer(200, { tokens });
    throw new Error(`unexpected ${method} ${path}`);
  });
}

function rowOf(name: string): HTMLElement {
  return screen.getByRole("cell", { name }).closest("tr")!;
}

describe("ApiTokensCard", () => {
  it("lists the tokens with their dates", async () => {
    serve([
      token({
        id: 1,
        name: "running",
        // An hour of slack, so the count does not tick over mid-test.
        expires_at: ago(-30 * DAY - 3_600_000),
        last_used_at: ago(DAY),
      }),
      token({ id: 2, name: "forever" }),
      token({ id: 3, name: "old", expires_at: ago(DAY) }),
    ]);
    render(<ApiTokensCard />);

    await screen.findByRole("table");
    const cells = (name: string) =>
      within(rowOf(name))
        .getAllByRole("cell")
        .map((c) => c.textContent);
    expect(cells("running").slice(1, 5)).toEqual([
      "api_a1b2…",
      "2 d ago",
      expect.stringMatching(/^in 30 d/),
      "1 d ago",
    ]);
    expect(cells("forever").slice(3, 5)).toEqual(["never", "never"]);
    expect(cells("old")[3]).toBe("expired");
  });

  it("says in a sentence that there are none", async () => {
    serve([]);
    render(<ApiTokensCard />);
    expect(await screen.findByText("No API tokens yet.")).toBeInTheDocument();
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.getByRole("button", { name: "Create" })).toBeDisabled();
  });

  it("creates a token, shows its secret and lists it", async () => {
    const user = userEvent.setup();
    serve([token()], {
      [`POST ${PATH}`]: () =>
        answer(201, {
          token: token({ id: 2, name: "nightly", prefix: "api_wxyz" }),
          secret: "api_wxyz-the-secret",
        }),
    });
    render(<ApiTokensCard />);

    const input = await screen.findByLabelText("Name");
    expect(input).toHaveAttribute("maxlength", "64");
    expect(screen.getByRole("button", { name: "90 days" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await user.click(screen.getByRole("button", { name: "30 days" }));
    await user.type(input, "  nightly {Enter}");

    expect(await screen.findByText("api_wxyz-the-secret")).toBeInTheDocument();
    expect(hub).toHaveBeenCalledWith("POST", PATH, {
      name: "nightly",
      expiresInDays: 30,
    });
    expect(screen.getByText(/It is not shown again/)).toBeInTheDocument();
    expect(rowOf("nightly")).toHaveTextContent("api_wxyz…");
    expect(rowOf("claude")).toBeInTheDocument();
    expect(input).toHaveValue("");
  });

  it("asks for a token that never expires with 0 days", async () => {
    const user = userEvent.setup();
    serve([], {
      [`POST ${PATH}`]: () =>
        answer(201, { token: token(), secret: "api_a1b2-secret" }),
    });
    render(<ApiTokensCard />);

    await user.type(await screen.findByLabelText("Name"), "claude");
    await user.click(screen.getByRole("button", { name: "Never" }));
    await user.click(screen.getByRole("button", { name: "Create" }));

    await screen.findByText("api_a1b2-secret");
    expect(hub).toHaveBeenCalledWith("POST", PATH, {
      name: "claude",
      expiresInDays: 0,
    });
  });

  it("does not create from a name of spaces", async () => {
    const user = userEvent.setup();
    serve([]);
    render(<ApiTokensCard />);
    await user.type(await screen.findByLabelText("Name"), "   {Enter}");
    expect(screen.getByRole("button", { name: "Create" })).toBeDisabled();
    expect(hub).toHaveBeenCalledTimes(1);
  });

  async function createOne(user: ReturnType<typeof userEvent.setup>) {
    await user.type(await screen.findByLabelText("Name"), "claude{Enter}");
    await screen.findByText("api_a1b2-secret");
  }

  const created = () =>
    answer(201, { token: token(), secret: "api_a1b2-secret" });

  it("copies the secret", async () => {
    const user = userEvent.setup();
    const writeText = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockResolvedValue();
    serve([], { [`POST ${PATH}`]: created });
    render(<ApiTokensCard />);
    await createOne(user);

    await user.click(screen.getByRole("button", { name: "Copy" }));
    expect(await screen.findByText("Copied")).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledWith("api_a1b2-secret");
  });

  it("says so when the browser will not copy", async () => {
    const user = userEvent.setup();
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(
      new Error("denied"),
    );
    serve([], { [`POST ${PATH}`]: created });
    render(<ApiTokensCard />);
    await createOne(user);

    await user.click(screen.getByRole("button", { name: "Copy" }));
    expect(await screen.findByText(/Could not copy/)).toBeInTheDocument();
    expect(screen.getByText("api_a1b2-secret")).toBeInTheDocument();
  });

  it("revokes after a confirmation, and drops the row and its secret", async () => {
    const user = userEvent.setup();
    serve([token({ id: 2, name: "other" })], {
      [`POST ${PATH}`]: created,
      [`DELETE ${PATH}/1`]: () => answer(204),
    });
    render(<ApiTokensCard />);
    await createOne(user);

    await user.click(screen.getByRole("button", { name: "Revoke claude" }));
    expect(hub).not.toHaveBeenCalledWith("DELETE", `${PATH}/1`, undefined);
    await user.click(
      screen.getByRole("button", { name: "Confirm revoke claude" }),
    );

    await waitFor(() =>
      expect(screen.queryByRole("cell", { name: "claude" })).toBeNull(),
    );
    expect(hub).toHaveBeenCalledWith("DELETE", `${PATH}/1`, undefined);
    expect(screen.queryByText("api_a1b2-secret")).toBeNull();
    expect(rowOf("other")).toBeInTheDocument();
  });

  it("keeps the token when the revoke is cancelled", async () => {
    const user = userEvent.setup();
    serve([token()]);
    render(<ApiTokensCard />);

    await user.click(
      await screen.findByRole("button", { name: "Revoke claude" }),
    );
    await user.click(
      screen.getByRole("button", { name: "Cancel revoking claude" }),
    );
    expect(
      screen.getByRole("button", { name: "Revoke claude" }),
    ).toBeInTheDocument();
    expect(hub).toHaveBeenCalledTimes(1);
  });

  describe("hands a failed call to the screen and says what failed", () => {
    it("reading the list", async () => {
      serve([], {
        [`GET ${PATH}`]: () => answer(401, { error: "unauthorized" }),
      });
      const onError = vi.fn();
      render(<ApiTokensCard onError={onError} />);
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "The API tokens could not be read: unauthorized",
      );
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({ status: 401 }),
      );
    });

    it("creating", async () => {
      const user = userEvent.setup();
      serve([], {
        [`POST ${PATH}`]: () => answer(500, { error: "internal error" }),
      });
      const onError = vi.fn();
      render(<ApiTokensCard onError={onError} />);
      const input = await screen.findByLabelText("Name");
      await user.type(input, "claude{Enter}");
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "The token was not created: internal error",
      );
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({ status: 500 }),
      );
      // Kept, so a retry is one click.
      expect(input).toHaveValue("claude");
    });

    it("revoking, with the row still there", async () => {
      const user = userEvent.setup();
      serve([token()], {
        [`DELETE ${PATH}/1`]: () => answer(500, { error: "internal error" }),
      });
      const onError = vi.fn();
      render(<ApiTokensCard onError={onError} />);
      await user.click(
        await screen.findByRole("button", { name: "Revoke claude" }),
      );
      await user.click(
        screen.getByRole("button", { name: "Confirm revoke claude" }),
      );
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "claude was not revoked: internal error",
      );
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({ status: 500 }),
      );
      expect(
        screen.getByRole("button", { name: "Revoke claude" }),
      ).toBeEnabled();
    });
  });
});
