import { EditorView } from "@codemirror/view";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { App } from "./App";

const server = setupServer(
  http.get("/api/root", () =>
    HttpResponse.json({
      id: "root-id",
      name: "Notes",
      kind: "folder",
      modifiedTime: "2026-11-01T10:00:00.000Z",
    }),
  ),
  http.get("/api/folders/:id/children", () => HttpResponse.json({ nodes: [] })),
);

beforeAll(() => {
  server.listen({ onUnhandledFrame: "error" });
});

afterEach(() => {
  history.replaceState(null, "", "/");
  server.resetHandlers();
});

afterAll(() => {
  server.close();
});

const NOT_SIGNED_IN_CODE = { code: "unauthenticated", message: "Not signed in", authMode: "code" };

/** `/api/session` answers 401 in code mode until `signIn()` is called, then the owner's session. */
function codeModeSession() {
  let signedIn = false;
  server.use(
    http.get("/api/session", () =>
      signedIn
        ? HttpResponse.json({ email: "owner@example.com", authMode: "code" })
        : HttpResponse.json(NOT_SIGNED_IN_CODE, { status: 401 }),
    ),
  );
  return {
    signIn: () => {
      signedIn = true;
    },
  };
}

async function submitCode(code: string) {
  const field = await screen.findByLabelText("Access code");
  fireEvent.change(field, { target: { value: code } });
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
}

describe("access-code sign-in", () => {
  it("code mode renders the access-code form instead of the Google link", async () => {
    codeModeSession();
    render(<App />);

    const field = await screen.findByLabelText("Access code");
    expect(field).toHaveAttribute("type", "password");
    const remember = screen.getByRole("checkbox", { name: "Remember me" });
    expect(remember).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Sign in" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Sign in with Google" })).not.toBeInTheDocument();
  });

  it("submits the code with remember checked, then loads the app", async () => {
    const session = codeModeSession();
    const bodies: unknown[] = [];
    server.use(
      http.post("/api/auth/code", async ({ request }) => {
        bodies.push(await request.json());
        session.signIn();
        return new HttpResponse(null, { status: 204 });
      }),
    );
    render(<App />);

    fireEvent.click(await screen.findByRole("checkbox", { name: "Remember me" }));
    expect(screen.getByRole("checkbox", { name: "Remember me" })).toBeChecked();
    await submitCode("correct horse battery");

    expect(
      await screen.findByRole("button", { name: /Account: owner@example\.com/ }),
    ).toBeInTheDocument();
    expect(bodies).toEqual([{ code: "correct horse battery", remember: true }]);
    expect(screen.queryByLabelText("Access code")).not.toBeInTheDocument();
  });

  it("submits remember false when the box is left unchecked", async () => {
    const session = codeModeSession();
    const bodies: unknown[] = [];
    server.use(
      http.post("/api/auth/code", async ({ request }) => {
        bodies.push(await request.json());
        session.signIn();
        return new HttpResponse(null, { status: 204 });
      }),
    );
    render(<App />);

    await submitCode("correct horse battery");

    expect(
      await screen.findByRole("button", { name: /Account: owner@example\.com/ }),
    ).toBeInTheDocument();
    expect(bodies).toEqual([{ code: "correct horse battery", remember: false }]);
  });

  it("a wrong code shows Wrong code and keeps the form", async () => {
    codeModeSession();
    server.use(
      http.post("/api/auth/code", () =>
        HttpResponse.json({ code: "unauthenticated", message: "Wrong code" }, { status: 401 }),
      ),
    );
    render(<App />);

    await submitCode("not the code at all");

    expect(await screen.findByRole("alert")).toHaveTextContent("Wrong code");
    expect(screen.getByLabelText("Access code")).toBeInTheDocument();
  });

  it("too many attempts shows how long to wait from Retry-After", async () => {
    codeModeSession();
    server.use(
      http.post("/api/auth/code", () =>
        HttpResponse.json(
          { code: "rate_limited", message: "Too many attempts. Try again later." },
          { status: 429, headers: { "Retry-After": "120" } },
        ),
      ),
    );
    render(<App />);

    await submitCode("not the code at all");

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Too many attempts");
    expect(alert).toHaveTextContent("2 minutes");
  });

  it("google mode on the 401 body still renders the Google link", async () => {
    server.use(
      http.get("/api/session", () =>
        HttpResponse.json(
          { code: "unauthenticated", message: "Not signed in", authMode: "google" },
          { status: 401 },
        ),
      ),
    );
    render(<App />);

    const link = await screen.findByRole("link", { name: "Sign in with Google" });
    expect(link).toHaveAttribute("href", "/api/auth/login");
    expect(screen.queryByLabelText("Access code")).not.toBeInTheDocument();
  });

  it("in code mode the unsaved-changes banner signs in in place instead of linking to Google", async () => {
    history.replaceState(null, "", "/?file=doc-id");
    let signedIn = true;
    const endedBody = {
      code: "unauthenticated",
      message: "Your session has ended. Sign in again.",
      reason: "session_ended",
      authMode: "code",
    };
    server.use(
      http.get("/api/session", () =>
        signedIn
          ? HttpResponse.json({ email: "owner@example.com", authMode: "code" })
          : HttpResponse.json(endedBody, { status: 401 }),
      ),
      http.get("/api/folders/:id/children", () =>
        HttpResponse.json({
          nodes: [
            {
              id: "doc-id",
              name: "a.md",
              kind: "markdown",
              modifiedTime: "2026-11-01T10:00:00.000Z",
            },
          ],
        }),
      ),
      http.get(
        "/api/files/:id/content",
        () =>
          new HttpResponse("original text", {
            status: 200,
            headers: { "Content-Type": "application/octet-stream", ETag: '"etag-1"' },
          }),
      ),
      http.put("/api/files/:id/content", () => {
        signedIn = false;
        return HttpResponse.json(endedBody, { status: 401 });
      }),
      http.post("/api/auth/code", () => {
        signedIn = true;
        return new HttpResponse(null, { status: 204 });
      }),
    );
    render(<App />);

    const preview = await screen.findByRole("region", { name: "Preview" });
    fireEvent.click(await within(preview).findByTestId("editor-canvas"));
    const editor = await screen.findByRole("region", { name: "Editor" });
    const view = await getEditorView(editor);
    act(() => {
      view.dispatch({
        changes: { from: 0, to: "original text".length, insert: "unsaved precious draft" },
      });
    });
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "s", metaKey: true, bubbles: true, cancelable: true }),
      );
    });

    const account = screen.getByRole("region", { name: "Account" });
    const banner = await within(account).findByRole("alert");
    expect(banner).toHaveTextContent("Your session has ended.");
    expect(within(account).queryByRole("link", { name: "Sign in again" })).not.toBeInTheDocument();
    expect(account.querySelector('a[href="/api/auth/login"]')).toBeNull();

    fireEvent.click(within(account).getByRole("button", { name: "Sign in again" }));
    const field = within(account).getByLabelText("Access code");
    expect(field).toHaveFocus();
    fireEvent.change(field, { target: { value: "correct horse battery" } });
    fireEvent.click(within(account).getByRole("button", { name: "Sign in" }));

    await waitFor(() =>
      expect(within(account).queryByText(/Your session has ended/)).not.toBeInTheDocument(),
    );
    expect(view.state.doc.toString()).toBe("unsaved precious draft");
    expect(screen.queryByRole("region", { name: "Sign in" })).not.toBeInTheDocument();
  });
});

async function getEditorView(region: HTMLElement): Promise<EditorView> {
  const find = () => {
    const textbox = region
      .querySelector('[data-testid="editor-host"]')
      ?.shadowRoot?.querySelector<HTMLElement>('[role="textbox"][aria-label="Note text"]');
    const view = textbox ? EditorView.findFromDOM(textbox) : null;
    if (!view) {
      throw new Error("CodeMirror EditorView not found");
    }
    return view;
  };
  await vi.waitFor(find);
  return find();
}
