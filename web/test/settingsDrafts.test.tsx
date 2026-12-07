// oxlint-disable-next-line import/no-unassigned-import -- registers the DOM before React loads
import "./dom.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import * as React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import {
  SettingsDraftsProvider,
  useSettingsDraft,
  useSettingsNavigation,
} from "../src/lib/SettingsDrafts.tsx";

/** A save the test settles by hand, recording when it started. */
function deferredSave() {
  const calls: string[] = [];
  let settle: { resolve: () => void; reject: (cause: Error) => void } | null =
    null;
  const save = (value: string) => {
    calls.push(value);
    return new Promise<void>((resolve, reject) => {
      settle = { resolve, reject };
    });
  };
  return {
    save,
    calls,
    resolve: () => settle?.resolve(),
    reject: (message: string) => settle?.reject(new Error(message)),
  };
}

type Draft = ReturnType<typeof useSettingsDraft<"poll">>;
type Navigation = ReturnType<typeof useSettingsNavigation>;

function renderSections(
  sections: {
    id: "poll" | "match-refresh";
    label: string;
    save: (value: string) => Promise<void>;
    valid?: (value: string) => boolean;
  }[]
) {
  const drafts: Partial<Record<"poll" | "match-refresh", Draft>> = {};
  const navigation: { current: Navigation | null } = { current: null };
  function Section({ index }: { index: number }) {
    const section = sections[index];
    drafts[section.id] = useSettingsDraft({
      id: section.id,
      label: section.label,
      initial: "",
      source: "saved",
      save: section.save,
      valid: section.valid,
    });
    return null;
  }
  function Bar() {
    navigation.current = useSettingsNavigation();
    return null;
  }
  render(
    <SettingsDraftsProvider>
      {sections.map((section, index) => (
        <Section key={section.id} index={index} />
      ))}
      <Bar />
    </SettingsDraftsProvider>
  );
  const edit = (id: "poll" | "match-refresh", value: string) =>
    act(() => drafts[id]?.setValue(value));
  const saveAll = async () => {
    const nav = navigation.current;
    assert.ok(nav);
    let outcome: Promise<void> = Promise.resolve();
    await act(async () => {
      outcome = nav.saveAll();
      // Let every save that starts without waiting reach its request.
      await Promise.resolve();
    });
    // Wrapped so awaiting `saveAll()` does not wait for the saves to settle.
    return { outcome };
  };
  return { drafts, navigation, edit, saveAll };
}

void test("Save all starts independent sections without waiting for each other", async () => {
  const poll = deferredSave();
  const refresh = deferredSave();
  const page = renderSections([
    { id: "poll", label: "Background scans", save: poll.save },
    { id: "match-refresh", label: "Match refresh", save: refresh.save },
  ]);
  page.edit("poll", "6");
  page.edit("match-refresh", "12");
  const { outcome } = await page.saveAll();
  assert.deepEqual(poll.calls, ["6"]);
  assert.deepEqual(refresh.calls, ["12"]);
  await act(async () => {
    refresh.resolve();
    poll.resolve();
    await outcome;
  });
  assert.equal(page.drafts.poll?.dirty, false);
  assert.equal(page.drafts["match-refresh"]?.dirty, false);
  assert.equal(page.navigation.current?.dirty, false);
});

void test("Save all reports which sections saved and keeps a failed section's changes to retry", async () => {
  const poll = deferredSave();
  const refresh = deferredSave();
  const page = renderSections([
    { id: "poll", label: "Background scans", save: poll.save },
    { id: "match-refresh", label: "Match refresh", save: refresh.save },
  ]);
  page.edit("poll", "6");
  page.edit("match-refresh", "12");
  const { outcome } = await page.saveAll();
  const failure = outcome.then(
    () => assert.fail("Save all should report the failed section"),
    (cause: unknown) => cause
  );
  await act(async () => {
    poll.reject("Server unavailable.");
    await Promise.resolve();
    refresh.resolve();
    await failure;
  });
  const cause = await failure;
  assert.ok(cause instanceof Error);
  assert.equal(
    cause.message,
    "Saved Match refresh. Background scans was not saved. Server unavailable."
  );
  assert.equal(page.drafts["match-refresh"]?.dirty, false);
  assert.equal(page.drafts.poll?.value, "6");
  assert.equal(page.drafts.poll?.status, "error");
  assert.deepEqual(page.navigation.current?.labels, ["Background scans"]);

  // The kept draft saves on the next attempt.
  const retry = await page.saveAll();
  assert.deepEqual(poll.calls, ["6", "6"]);
  await act(async () => {
    poll.resolve();
    await retry.outcome;
  });
  assert.equal(page.navigation.current?.dirty, false);
});

void test("Save all saves valid sections and leaves an invalid one to fix", async () => {
  const poll = deferredSave();
  const refresh = deferredSave();
  const page = renderSections([
    {
      id: "poll",
      label: "Background scans",
      save: poll.save,
      valid: (value) => value !== "never",
    },
    { id: "match-refresh", label: "Match refresh", save: refresh.save },
  ]);
  page.edit("poll", "never");
  page.edit("match-refresh", "12");
  const { outcome } = await page.saveAll();
  const failure = outcome.then(
    () => assert.fail("Save all should report the invalid section"),
    (cause: unknown) => cause
  );
  await act(async () => {
    refresh.resolve();
    await failure;
  });
  const cause = await failure;
  assert.ok(cause instanceof Error);
  assert.equal(
    cause.message,
    "Saved Match refresh. Background scans has fields to fix."
  );
  assert.deepEqual(poll.calls, []);
  assert.equal(page.drafts.poll?.value, "never");
  assert.deepEqual(page.navigation.current?.labels, ["Background scans"]);
});

void test("discarding every change clears a section's message about its edited values", () => {
  const navigation: { current: Navigation | null } = { current: null };
  const draft: { current: Draft | null } = { current: null };
  function Section() {
    const [message, setMessage] = React.useState<string | null>(null);
    draft.current = useSettingsDraft({
      id: "poll",
      label: "Polling",
      initial: "",
      source: "saved",
      save: async () => {},
      onDiscard: () => setMessage(null),
    });
    return (
      <>
        <button type="button" onClick={() => setMessage("Test passed.")}>
          Test
        </button>
        {message && <p role="status">{message}</p>}
      </>
    );
  }
  function Bar() {
    navigation.current = useSettingsNavigation();
    return null;
  }
  render(
    <SettingsDraftsProvider>
      <Section />
      <Bar />
    </SettingsDraftsProvider>
  );
  act(() => draft.current?.setValue("edited"));
  fireEvent.click(screen.getByRole("button", { name: "Test" }));
  assert.equal(screen.getByRole("status").textContent, "Test passed.");

  act(() => navigation.current?.discardAll());
  assert.equal(screen.queryByRole("status")?.textContent, undefined);
  assert.equal(draft.current?.value, "saved");
});
