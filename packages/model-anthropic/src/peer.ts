/** Load an optional peer SDK on first use, naming the package to install when it is missing. */
export async function loadPeer<T>(
  name: string,
  factory: string,
  load: () => Promise<T>,
): Promise<T> {
  try {
    return await load();
  } catch (cause) {
    throw new Error(`${factory} needs ${name} installed beside @agentick/model-anthropic`, {
      cause,
    });
  }
}
