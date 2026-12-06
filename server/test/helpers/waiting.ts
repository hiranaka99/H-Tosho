/** Wait until `done` holds; what is waited for runs on its own. */
export async function until(
  done: () => boolean | Promise<boolean>,
  what: string
): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/**
 * Wait for a Task to settle and return it as `read` then has it. The Task is
 * read through the caller, which loaded the queue after naming its data
 * directory.
 */
export async function settledTask<Task extends { status: string }>(
  read: () => Task | null | undefined,
  what = "the Task"
): Promise<Task> {
  let settled: Task | undefined;
  await until(() => {
    const task = read();
    if (task && !["queued", "running"].includes(task.status)) settled = task;
    return settled !== undefined;
  }, `${what} to settle`);
  return settled!;
}
