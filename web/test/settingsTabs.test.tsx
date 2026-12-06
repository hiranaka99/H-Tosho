// oxlint-disable-next-line import/no-unassigned-import -- registers the DOM before React loads
import "./dom.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import * as React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import {
  SettingsDraftsProvider,
  useSettingsDraft,
} from "../src/lib/SettingsDrafts.tsx";
import {
  SettingsTabs,
  useVisitedTabs,
} from "../src/components/SettingsTabs.tsx";

declare module "../src/lib/SettingsDrafts.tsx" {
  interface SettingsDraftValues {
    "test-first": string;
    "test-second": string;
  }
}

type Tab = "first" | "second";
const TABS = [
  { id: "first", label: "First" },
  { id: "second", label: "Second" },
] as const;
const tabOf = (id: string): Tab => (id === "test-first" ? "first" : "second");

function Field({ id }: { id: "test-first" | "test-second" }) {
  const draft = useSettingsDraft({
    id,
    label: id,
    initial: "",
    save: async () => undefined,
  });
  return (
    <input
      aria-label={id}
      value={draft.value}
      onChange={(event) => draft.setValue(event.target.value)}
    />
  );
}

void test("a draft change marks its tab without re-rendering the other panels", async () => {
  const commits: string[] = [];
  const count = (id: string) => () => commits.push(id);
  function Page() {
    const [tab, setTab] = React.useState<Tab>("first");
    return (
      <>
        <SettingsTabs
          items={TABS}
          tabOf={tabOf}
          value={tab}
          onChange={setTab}
          label="Settings sections"
          panelId="panel"
        />
        <React.Profiler id="first" onRender={count("first")}>
          <div hidden={tab !== "first"}>
            <Field id="test-first" />
          </div>
        </React.Profiler>
        <React.Profiler id="second" onRender={count("second")}>
          <div hidden={tab !== "second"}>
            <Field id="test-second" />
          </div>
        </React.Profiler>
      </>
    );
  }
  render(
    <SettingsDraftsProvider>
      <Page />
    </SettingsDraftsProvider>
  );
  commits.length = 0;

  await act(async () => {
    fireEvent.change(screen.getByLabelText("test-second"), {
      target: { value: "edited" },
    });
  });

  assert.ok(screen.getByRole("tab", { name: /^Second\W+unsaved changes$/ }));
  assert.ok(screen.getByRole("tab", { name: "First" }));
  assert.deepEqual(commits, ["second"]);
});

void test("a first visit mounts its panel in one render, and visited panels keep their drafts", async () => {
  let renders = 0;
  function Page() {
    renders++;
    const [tab, setTab] = React.useState<Tab>("first");
    const mounted = useVisitedTabs(tab);
    return (
      <>
        <SettingsTabs
          items={TABS}
          tabOf={tabOf}
          value={tab}
          onChange={setTab}
          label="Settings sections"
          panelId="panel"
        />
        {mounted("first") && (
          <div hidden={tab !== "first"}>
            <Field id="test-first" />
          </div>
        )}
        {mounted("second") && (
          <div hidden={tab !== "second"}>
            <Field id="test-second" />
          </div>
        )}
      </>
    );
  }
  render(
    <SettingsDraftsProvider>
      <Page />
    </SettingsDraftsProvider>
  );
  assert.equal(screen.queryByLabelText("test-second"), null);
  fireEvent.change(screen.getByLabelText("test-first"), {
    target: { value: "kept" },
  });

  renders = 0;
  await act(async () => {
    fireEvent.click(screen.getByRole("tab", { name: "Second" }));
  });
  assert.equal(renders, 1);
  assert.ok(screen.getByLabelText("test-second"));

  await act(async () => {
    fireEvent.click(screen.getByRole("tab", { name: /^First\b/ }));
  });
  assert.equal(
    screen.getByLabelText<HTMLInputElement>("test-first").value,
    "kept"
  );
  assert.ok(screen.getByLabelText("test-second").closest("[hidden]"));
});
