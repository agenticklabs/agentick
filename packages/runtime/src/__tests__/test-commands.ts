/** The commands this package's specs declare on their own harnesses. */
type Untyped = { input: unknown; output: unknown };

declare module "../substrate/base-harness.js" {
  interface CommandRegistry {
    "tool:add": Untyped;
    "tool:dispatch": Untyped;
    "tool:echo": Untyped;
    "tool:gen": Untyped;
    "tool:generate_stream": Untyped;
    "tool:hidden": Untyped;
    "tool:x": Untyped;
    "timeline:compact": Untyped;
  }
}

export {};
