/** A real `OpenRouterGateway` over captured capability records, and the tool harness around it. */
import { OpenRouterGateway } from '../../src/gateways/openrouter.js';
import { parseImageModelEndpoints } from '../../src/gateways/openrouterImages.js';
import { startMcpHarness, SILENT_LOGGER, type McpHarness } from './mcp.js';

/** A gateway that already knows these records (none = capabilities not loaded). */
export function gatewayWith(...records: Array<{ id: string }>): OpenRouterGateway {
  const gw = new OpenRouterGateway('k', SILENT_LOGGER);
  for (const record of records) gw.setImageCapabilities(parseImageModelEndpoints(record.id, record, 0)!);
  return gw;
}

/** Run `run` against the real tools configured with `image`, then close. */
export async function withHarness(gateway: OpenRouterGateway, image: Record<string, unknown>, run: (h: McpHarness) => Promise<void>): Promise<void> {
  const h = await startMcpHarness({ gateway, clientName: 'openrouter-records', tmpPrefix: 'air-records-', image });
  try {
    await run(h);
  } finally {
    await h.close();
  }
}
