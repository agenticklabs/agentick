declare global {
  namespace Agentick {
    interface WireMethods {
      "orders/status": {
        params: { sessionId: string; id: string };
        result: { status: "pending" | "shipped" };
      };
    }
  }
}
export {};
