/**
 * Preloaded into a command under test, so that its piped input behaves like a
 * terminal: what is typed appears in the output unless the command turns that
 * off by switching to raw mode.
 */
let raw = false;
const { stdin } = process;
Object.assign(stdin, {
  isTTY: true,
  setRawMode(mode: boolean) {
    raw = mode;
    return stdin;
  },
});
const emit = stdin.emit.bind(stdin) as (...args: unknown[]) => boolean;
stdin.emit = (...args: unknown[]) => {
  if (args[0] === "data" && !raw) process.stdout.write(args[1] as Buffer);
  return emit(...args);
};
