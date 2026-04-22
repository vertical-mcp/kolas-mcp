#!/usr/bin/env node
/**
 * KOLAS MCP Server
 *
 * MCP server for Korea's KOLAS (Korean Laboratory Accreditation Scheme),
 * the national accreditation body under KATS (국가기술표준원). KOLAS
 * accredits calibration, testing, inspection, medical-testing, reference-
 * material-producer, and proficiency-testing laboratories under
 * ISO/IEC 17025, ISO/IEC 17020, ISO 15189, ISO 17034, ISO/IEC 17043.
 *
 * Data sources:
 *   - https://www.knab.go.kr  (live search, public HTML — no key needed)
 *   - https://data.go.kr dataset 15054300 (annual statistics — ServiceKey)
 *
 * Runs in two modes:
 *   1. Local stdio (CLI):  `npx @vertical-mcp/kolas-mcp`
 *   2. Smithery-hosted HTTP: Smithery imports `createServer` (default)
 *      and wraps it in their StreamableHTTP transport.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { pathToFileURL } from "url";

import {
  searchAccreditedLabs,
  getLabDetails,
  getKolasStatistics,
} from "./providers/kolas.js";

// --------------------------------------------------------------------------
// Smithery session config
// --------------------------------------------------------------------------

export const configSchema = z.object({
  kolasServiceKey: z
    .string()
    .optional()
    .describe(
      "data.go.kr ServiceKey for the KOLAS annual-statistics endpoint " +
        "(dataset 15054300). Optional — the live lab search tools work " +
        "without a key. Register free at https://data.go.kr."
    ),
});

export type Config = z.infer<typeof configSchema>;

// --------------------------------------------------------------------------
// Tool input schemas
// --------------------------------------------------------------------------

const CategoryEnum = z.enum([
  "CALIBRATION",
  "TESTING",
  "INSPECTION",
  "MEDICAL",
  "REFERENCE",
  "PROFICIENCY",
  "ALL",
]);

const SearchAccreditedLabsSchema = z.object({
  query: z
    .string()
    .optional()
    .describe(
      "Free-text query matching lab name, scope, or address (Korean or " +
        "English). Omit to list all labs in the selected category."
    ),
  category: CategoryEnum.default("ALL").describe(
    "Accreditation category: CALIBRATION (교정), TESTING (시험), " +
      "INSPECTION (검사), MEDICAL (의료시험), REFERENCE (표준물질생산, " +
      "ISO 17034), PROFICIENCY (숙련도시험), or ALL (default)."
  ),
  page: z.number().int().min(1).default(1),
  page_size: z.number().int().min(1).max(50).default(20),
});

const GetLabDetailsSchema = z.object({
  accreditation_no: z
    .string()
    .regex(/^[A-Z]{2}[0-9A-Za-z-]+$/)
    .describe(
      "KOLAS accreditation number. Examples: 'KT1328' (testing, legacy " +
        "format), 'KC26-455' (calibration, year-prefixed format), 'KR012' " +
        "(reference material producer, ISO 17034). First two letters encode " +
        "category: KC=교정, KT=시험, KI=검사, KM=의료, KR=표준물질, KP=숙련도."
    ),
});

const GetKolasStatisticsSchema = z.object({
  year: z
    .string()
    .regex(/^\d{4}$/)
    .optional()
    .describe("Report year YYYY. Omit to return all available years."),
  category: CategoryEnum.default("ALL").describe(
    "Filter by category. 'ALL' returns every category."
  ),
});

// --------------------------------------------------------------------------
// Factory: create a fully-wired MCP Server
// --------------------------------------------------------------------------

export default function createServer(
  { config }: { config?: Config } = {}
): Server {
  if (config?.kolasServiceKey && !process.env.KOLAS_SERVICE_KEY) {
    process.env.KOLAS_SERVICE_KEY = config.kolasServiceKey;
  }

  const server = new Server(
    {
      name: "kolas-mcp",
      version: "0.1.0",
    },
    {
      capabilities: {
        tools: {},
      },
    }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: "search_accredited_labs",
        description:
          "Search KOLAS-accredited laboratories by free-text query and " +
          "accreditation category. Returns a paginated list of labs with " +
          "accreditation number, name, category, scope fields, and " +
          "validity end date. Data source: knab.go.kr (no API key needed).",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string" },
            category: {
              type: "string",
              enum: [
                "CALIBRATION",
                "TESTING",
                "INSPECTION",
                "MEDICAL",
                "REFERENCE",
                "PROFICIENCY",
                "ALL",
              ],
              default: "ALL",
            },
            page: { type: "number", default: 1 },
            page_size: { type: "number", default: 20 },
          },
        },
      },
      {
        name: "get_lab_details",
        description:
          "Fetch full detail for a single KOLAS-accredited lab by " +
          "accreditation number. Returns metadata (name, address, phone, " +
          "contact, status), the scope-of-accreditation table, and the " +
          "accreditation history (initial accreditation, renewals, " +
          "extensions, suspensions). Data source: knab.go.kr.",
        inputSchema: {
          type: "object",
          properties: {
            accreditation_no: {
              type: "string",
              pattern: "^[A-Z]{2}[0-9A-Za-z-]+$",
            },
          },
          required: ["accreditation_no"],
        },
      },
      {
        name: "get_kolas_statistics",
        description:
          "Return annual KOLAS accreditation statistics — number of " +
          "accredited organizations per category per year. Data source: " +
          "data.go.kr dataset 15054300 (산업통상자원부_기술표준통계_" +
          "한국인정기구(KOLAS) 인정현황). Requires KOLAS_SERVICE_KEY.",
        inputSchema: {
          type: "object",
          properties: {
            year: { type: "string", pattern: "^\\d{4}$" },
            category: {
              type: "string",
              enum: [
                "CALIBRATION",
                "TESTING",
                "INSPECTION",
                "MEDICAL",
                "REFERENCE",
                "PROFICIENCY",
                "ALL",
              ],
              default: "ALL",
            },
          },
        },
      },
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;

    try {
      switch (name) {
        case "search_accredited_labs": {
          const input = SearchAccreditedLabsSchema.parse(args);
          const results = await searchAccreditedLabs(input);
          return {
            content: [
              { type: "text", text: JSON.stringify(results, null, 2) },
            ],
          };
        }

        case "get_lab_details": {
          const input = GetLabDetailsSchema.parse(args);
          const detail = await getLabDetails(input);
          return {
            content: [
              { type: "text", text: JSON.stringify(detail, null, 2) },
            ],
          };
        }

        case "get_kolas_statistics": {
          const input = GetKolasStatisticsSchema.parse(args);
          const stats = await getKolasStatistics(input);
          return {
            content: [
              { type: "text", text: JSON.stringify(stats, null, 2) },
            ],
          };
        }

        default:
          return {
            content: [{ type: "text", text: `Unknown tool: ${name}` }],
            isError: true,
          };
      }
    } catch (err) {
      return {
        content: [
          {
            type: "text",
            text: `Error: ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
        isError: true,
      };
    }
  });

  return server;
}

// --------------------------------------------------------------------------
// Smithery sandbox factory (build-time tool scanning)
// --------------------------------------------------------------------------

export function createSandboxServer(): Server {
  return createServer({
    config: {
      kolasServiceKey: undefined,
    },
  });
}

// --------------------------------------------------------------------------
// Local stdio bootstrap (only when executed directly, not imported)
// --------------------------------------------------------------------------

async function main() {
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("kolas-mcp server running on stdio");
}

const invokedDirectly =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  main().catch((err) => {
    console.error("Fatal:", err);
    process.exit(1);
  });
}
