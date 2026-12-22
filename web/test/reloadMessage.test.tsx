// oxlint-disable-next-line import/no-unassigned-import -- registers the DOM before React loads
import "./dom.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import * as React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "../src/components/dialog.tsx";
import { PageErrorBoundary } from "../src/components/PageErrorBoundary.tsx";
import { ReloadPrompt } from "../src/components/ReloadMessage.tsx";
import { login } from "../src/lib/api/auth.ts";
import { lazyDialog, lazyPart } from "../src/lib/lazyPart.tsx";

const missingFile = () =>
  Promise.reject(new TypeError("Failed to fetch dynamically imported module"));

void test("a card that can't load is replaced by the reload message, and the page around it stays", async () => {
  const Card = lazyPart<object>(missingFile);
  render(
    <PageErrorBoundary resetKey="/settings">
      <p>Other settings</p>
      <React.Suspense fallback={null}>
        <Card />
      </React.Suspense>
    </PageErrorBoundary>
  );
  const message = await screen.findByRole("alert");
  assert.match(message.textContent, /H-Tosho was updated/);
  assert.ok(screen.getByRole("button", { name: "Reload" }));
  assert.ok(screen.getByText("Other settings"));
});

void test("an error in a part that did load keeps the page's own message and Try again", async (t) => {
  t.mock.method(console, "error", () => {});
  let broken = true;
  const Page = lazyPart(() =>
    Promise.resolve({
      default: () => {
        if (broken) throw new Error("Bad date");
        return <p>Tasks</p>;
      },
    })
  );
  render(
    <PageErrorBoundary resetKey="/jobs">
      <React.Suspense fallback={null}>
        <Page />
      </React.Suspense>
    </PageErrorBoundary>
  );
  await screen.findByText("Something went wrong on this page.");
  assert.ok(screen.getByText("Bad date"));
  assert.equal(screen.queryByText("H-Tosho was updated"), null);

  broken = false;
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  assert.ok(screen.getByText("Tasks"));
});

const Second = lazyDialog<{ onClose: () => void }>(
  missingFile,
  (props) => props.onClose
);

/** A dialog with choices in it that opens a second one, which can't load. */
function ReviewPage() {
  const [review, setReview] = React.useState(true);
  const [second, setSecond] = React.useState(false);
  return (
    <>
      <Dialog open={review} onOpenChange={setReview}>
        <DialogContent>
          <DialogTitle>Review</DialogTitle>
          <DialogDescription>Choices made so far</DialogDescription>
          <button onClick={() => setSecond(true)}>Open second</button>
        </DialogContent>
      </Dialog>
      <React.Suspense fallback={null}>
        {second && <Second onClose={() => setSecond(false)} />}
      </React.Suspense>
    </>
  );
}

async function openSecond() {
  fireEvent.click(screen.getByText("Open second"));
  await screen.findByText("H-Tosho was updated");
  return screen.getByText("Not now");
}

void test("putting the message away leaves the dialog underneath open", async () => {
  render(<ReviewPage />);
  // Radix starts listening for presses outside in a timer of its own.
  await new Promise((resolve) => setTimeout(resolve, 0));

  const notNow = await openSecond();
  fireEvent.pointerDown(notNow);
  fireEvent.focusIn(notNow);
  fireEvent.click(notNow);
  assert.equal(screen.queryByText("H-Tosho was updated"), null);
  assert.ok(screen.getByText("Choices made so far"));

  fireEvent.keyDown(await openSecond(), { key: "Escape" });
  assert.equal(screen.queryByText("H-Tosho was updated"), null);
  assert.ok(screen.getByText("Choices made so far"));
});

const refusal = (body: object) => () =>
  Promise.resolve(Response.json(body, { status: 403 }));

void test("a change refused because the tab is out of date shows the reload message", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", refusal({ error: "No" }));
  render(<ReloadPrompt />);
  await act(() => assert.rejects(login("owner", "correct horse"), /No/));
  assert.equal(screen.queryByText("H-Tosho was updated"), null);

  fetch.mock.mockImplementation(
    refusal({ error: "Refused", code: "not-from-web-app" })
  );
  await act(() => assert.rejects(login("owner", "correct horse"), /Refused/));
  assert.ok(screen.getByText("H-Tosho was updated"));
  assert.ok(screen.getByRole("button", { name: "Reload" }));

  fireEvent.click(screen.getByRole("button", { name: "Not now" }));
  assert.equal(screen.queryByText("H-Tosho was updated"), null);
});
