// oxlint-disable-next-line import/no-unassigned-import -- registers the DOM before React loads
import "./dom.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { fireEvent, render, screen } from "@testing-library/react";
import { useHeldOrder } from "../src/lib/useHeldOrder.ts";

interface Row {
  id: number;
}

const rowId = (row: Row) => row.id;

function renderList(initial: readonly Row[], active: boolean) {
  const counter = { renders: 0 };
  function List({
    rows,
    holdable,
  }: {
    rows: readonly Row[];
    holdable: boolean;
  }) {
    counter.renders++;
    const held = useHeldOrder(rows, rowId, holdable);
    return (
      <ul
        aria-label="Tasks"
        onPointerEnter={held.onPointerEnter}
        onPointerLeave={held.onPointerLeave}
      >
        {held.items.map((row) => (
          <li key={row.id}>{row.id}</li>
        ))}
      </ul>
    );
  }
  const view = render(<List rows={initial} holdable={active} />);
  const list = screen.getByRole("list", { name: "Tasks" });
  return {
    counter,
    list,
    order: () =>
      screen.getAllByRole("listitem").map((item) => Number(item.textContent)),
    update: (rows: readonly Row[], nextActive = active) =>
      view.rerender(<List rows={rows} holdable={nextActive} />),
  };
}

const rows = (...ids: number[]) => ids.map((id) => ({ id }));

void test("pointer entry and exit on an idle list do not re-render it", () => {
  const list = renderList(rows(3, 2, 1), false);
  const before = list.counter.renders;
  fireEvent.pointerEnter(list.list, { pointerType: "mouse" });
  fireEvent.pointerLeave(list.list, { pointerType: "mouse" });
  assert.equal(list.counter.renders, before);
});

void test("while Tasks are active, rows hold their order under the pointer and catch up on exit", () => {
  const list = renderList(rows(3, 2, 1), true);
  fireEvent.pointerEnter(list.list, { pointerType: "mouse" });
  list.update(rows(1, 3, 2));
  assert.deepEqual(list.order(), [3, 2, 1]);
  fireEvent.pointerLeave(list.list, { pointerType: "mouse" });
  assert.deepEqual(list.order(), [1, 3, 2]);
});

void test("rows new to the list while held go after the held ones, newest first", () => {
  const list = renderList(rows(3, 2), true);
  fireEvent.pointerEnter(list.list, { pointerType: "mouse" });
  list.update(rows(4, 5, 2, 3));
  assert.deepEqual(list.order(), [3, 2, 5, 4]);
});

void test("touch never holds the order", () => {
  const list = renderList(rows(3, 2, 1), true);
  fireEvent.pointerEnter(list.list, { pointerType: "touch" });
  list.update(rows(1, 3, 2));
  assert.deepEqual(list.order(), [1, 3, 2]);
});

void test("rows start holding their order when a Task becomes active under a pointer already over the list", () => {
  const list = renderList(rows(3, 2, 1), false);
  fireEvent.pointerEnter(list.list, { pointerType: "mouse" });
  list.update(rows(1, 3, 2), true);
  assert.deepEqual(list.order(), [3, 2, 1]);
  list.update(rows(2, 1, 3), true);
  assert.deepEqual(list.order(), [3, 2, 1]);
  fireEvent.pointerLeave(list.list, { pointerType: "mouse" });
  assert.deepEqual(list.order(), [2, 1, 3]);
});

void test("a pointer that left an idle list does not hold it once a Task becomes active", () => {
  const list = renderList(rows(3, 2, 1), false);
  fireEvent.pointerEnter(list.list, { pointerType: "mouse" });
  fireEvent.pointerLeave(list.list, { pointerType: "mouse" });
  list.update(rows(1, 3, 2), true);
  assert.deepEqual(list.order(), [1, 3, 2]);
});
