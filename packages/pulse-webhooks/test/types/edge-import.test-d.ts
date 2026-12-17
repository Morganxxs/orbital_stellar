// Type test: a consumer imports the edge helpers through the "./edge" subpath export.
// Compiled under moduleResolution "bundler" (tsconfig.typetest.bundler.json) and "NodeNext"
// (tsconfig.typetest.nodenext.json); either failing to resolve the subpath fails `pnpm test:types`.
import {
  verifyWebhookEdge,
  verifyWebhookEdgeRaw,
  verifyWebhookEdgeStream,
} from "@orbital-stellar/pulse-webhooks/edge";
import type { NormalizedEvent } from "@orbital-stellar/pulse-core";

export async function check(request: Request, secret: string): Promise<NormalizedEvent | null> {
  const payload = await request.text();
  const signature = request.headers.get("x-orbital-signature") ?? "";
  const timestamp = request.headers.get("x-orbital-timestamp") ?? "";
  return verifyWebhookEdge(payload, signature, secret, timestamp);
}

export const helpers = [verifyWebhookEdgeRaw, verifyWebhookEdgeStream] as const;
