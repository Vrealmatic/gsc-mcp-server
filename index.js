#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { google } from "googleapis";
import { z } from "zod";
import { readFileSync } from "fs";

// Subcommand: `gsc-mcp-server get-token` runs the interactive OAuth helper,
// which prints a config.json and exits the process on its own.
if (process.argv[2] === "get-token") {
  await import("./get-token.js");
}

// Credentials can be loaded from a file (--config /path/to/config.json) or from env vars
let CLIENT_ID, CLIENT_SECRET, REFRESH_TOKEN, SITE_URL, SITES;

const configArgIndex = process.argv.indexOf("--config");
if (configArgIndex !== -1 && process.argv[configArgIndex + 1]) {
  const configPath = process.argv[configArgIndex + 1];
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  ({ CLIENT_ID, CLIENT_SECRET, REFRESH_TOKEN, SITE_URL, SITES } = config);
} else {
  ({ CLIENT_ID, CLIENT_SECRET, REFRESH_TOKEN, SITE_URL, SITES } = process.env);
}

// Build the list of properties this server may query. Either:
//   - SITES: an array (config file) or comma-separated string (env), or
//   - SITE_URL: a single property (back-compatible).
const configuredSites = (() => {
  if (Array.isArray(SITES)) return SITES.map((s) => String(s).trim()).filter(Boolean);
  if (typeof SITES === "string" && SITES.trim()) {
    return SITES.split(",").map((s) => s.trim()).filter(Boolean);
  }
  if (SITE_URL) return [SITE_URL];
  return [];
})();

if (!CLIENT_ID || !CLIENT_SECRET || !REFRESH_TOKEN || configuredSites.length === 0) {
  console.error(
    "Missing credentials. Use --config /path/to/config.json or set env vars CLIENT_ID, CLIENT_SECRET, REFRESH_TOKEN, and SITE_URL (or SITES for multiple).\n" +
      "Run `npx github:Vrealmatic/gsc-mcp-server get-token` to obtain a refresh token."
  );
  process.exit(1);
}

const auth = new google.auth.OAuth2(CLIENT_ID, CLIENT_SECRET);
auth.setCredentials({ refresh_token: REFRESH_TOKEN });

const searchconsole = google.searchconsole({ version: "v1", auth });

// Resolve which property a tool call targets. With one site configured the
// `requested` argument is optional; with several it must be given (otherwise we
// throw a message that lists the options so the assistant can ask the user).
function resolveSite(requested) {
  if (requested) {
    const exact = configuredSites.find((s) => s === requested);
    if (exact) return exact;
    const loose = configuredSites.filter((s) =>
      s.toLowerCase().includes(requested.toLowerCase())
    );
    if (loose.length === 1) return loose[0];
    if (loose.length > 1) {
      throw new Error(
        `Ambiguous site "${requested}". Matches: ${loose.join(", ")}. Specify one exactly.`
      );
    }
    throw new Error(
      `Unknown site "${requested}". Configured sites: ${configuredSites.join(", ")}.`
    );
  }
  if (configuredSites.length === 1) return configuredSites[0];
  throw new Error(
    `Multiple sites are configured — specify which one to use via the "siteUrl" argument. ` +
      `Available: ${configuredSites.join(", ")}.`
  );
}

// Helper for calling the Search Console API against a resolved property
async function fetchAnalytics(siteUrl, params) {
  const res = await searchconsole.searchanalytics.query({
    siteUrl,
    requestBody: params,
  });
  return res.data.rows ?? [];
}

function formatRows(rows, dimensions) {
  return rows.map((row) => {
    const obj = {};
    if (row.keys) {
      dimensions.forEach((dim, i) => {
        obj[dim] = row.keys[i];
      });
    }
    obj.clicks = row.clicks;
    obj.impressions = row.impressions;
    obj.ctr = row.ctr ? `${(row.ctr * 100).toFixed(2)}%` : "0%";
    obj.position = row.position ? row.position.toFixed(1) : null;
    return obj;
  });
}

// ── Server ─────────────────────────────────────────────────────────────────

const server = new McpServer({
  name: "gsc-mcp-server",
  version: "1.0.0",
});

// ── Tool 1: search_analytics ───────────────────────────────────────────────

server.tool(
  "search_analytics",
  "Returns Google Search Console data for a given date range and dimensions. Dimensions: query, page, country, device, date.",
  {
    startDate: z.string().describe("Start date in YYYY-MM-DD format"),
    endDate: z.string().describe("End date in YYYY-MM-DD format"),
    dimensions: z
      .array(z.enum(["query", "page", "country", "device", "date"]))
      .default(["query"])
      .describe("Dimensions to group by"),
    rowLimit: z.number().default(50).describe("Maximum number of rows (max 25000)"),
    pageFilter: z.string().optional().describe("Filter to a specific URL or URL prefix"),
    queryFilter: z.string().optional().describe("Filter to a specific query (contains)"),
    siteUrl: z
      .string()
      .optional()
      .describe("Which property to query. Required when several sites are configured; call list_sites to see them."),
  },
  async ({ startDate, endDate, dimensions, rowLimit, pageFilter, queryFilter, siteUrl }) => {
    const site = resolveSite(siteUrl);
    const dimensionFilterGroups = [];

    if (pageFilter) {
      dimensionFilterGroups.push({
        filters: [{ dimension: "page", operator: "contains", expression: pageFilter }],
      });
    }
    if (queryFilter) {
      dimensionFilterGroups.push({
        filters: [{ dimension: "query", operator: "contains", expression: queryFilter }],
      });
    }

    const params = {
      startDate,
      endDate,
      dimensions,
      rowLimit,
      ...(dimensionFilterGroups.length > 0 && { dimensionFilterGroups }),
    };

    const rows = await fetchAnalytics(site, params);
    const formatted = formatRows(rows, dimensions);

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({ site, period: `${startDate} → ${endDate}`, rowCount: rows.length, rows: formatted }, null, 2),
        },
      ],
    };
  }
);

// ── Tool 2: compare_periods ────────────────────────────────────────────────

server.tool(
  "compare_periods",
  "Compares two date ranges and finds the pages or queries with the biggest drops or gains in clicks/impressions. Ideal for diagnosing traffic drops.",
  {
    period1Start: z.string().describe("Start of the reference (older) period YYYY-MM-DD"),
    period1End: z.string().describe("End of the reference period YYYY-MM-DD"),
    period2Start: z.string().describe("Start of the compared (newer) period YYYY-MM-DD"),
    period2End: z.string().describe("End of the compared period YYYY-MM-DD"),
    dimension: z.enum(["page", "query"]).default("page").describe("Dimension to compare by"),
    rowLimit: z.number().default(100).describe("Rows to fetch from each period"),
    sortBy: z.enum(["clicks_diff", "impressions_diff"]).default("clicks_diff").describe("Sort results by"),
    siteUrl: z
      .string()
      .optional()
      .describe("Which property to query. Required when several sites are configured; call list_sites to see them."),
  },
  async ({ period1Start, period1End, period2Start, period2End, dimension, rowLimit, sortBy, siteUrl }) => {
    const site = resolveSite(siteUrl);
    const [rows1, rows2] = await Promise.all([
      fetchAnalytics(site, { startDate: period1Start, endDate: period1End, dimensions: [dimension], rowLimit }),
      fetchAnalytics(site, { startDate: period2Start, endDate: period2End, dimensions: [dimension], rowLimit }),
    ]);

    const map1 = new Map(rows1.map((r) => [r.keys[0], r]));
    const map2 = new Map(rows2.map((r) => [r.keys[0], r]));

    const allKeys = new Set([...map1.keys(), ...map2.keys()]);
    const comparison = [];

    for (const key of allKeys) {
      const r1 = map1.get(key) ?? { clicks: 0, impressions: 0, ctr: 0, position: null };
      const r2 = map2.get(key) ?? { clicks: 0, impressions: 0, ctr: 0, position: null };

      const clicksDiff = (r2.clicks ?? 0) - (r1.clicks ?? 0);
      const impressionsDiff = (r2.impressions ?? 0) - (r1.impressions ?? 0);

      comparison.push({
        [dimension]: key,
        period1_clicks: r1.clicks ?? 0,
        period2_clicks: r2.clicks ?? 0,
        clicks_diff: clicksDiff,
        clicks_diff_pct: r1.clicks ? `${((clicksDiff / r1.clicks) * 100).toFixed(1)}%` : "nové",
        period1_impressions: r1.impressions ?? 0,
        period2_impressions: r2.impressions ?? 0,
        impressions_diff: impressionsDiff,
        period1_position: r1.position ? r1.position.toFixed(1) : null,
        period2_position: r2.position ? r2.position.toFixed(1) : null,
      });
    }

    const sorted = comparison.sort((a, b) => a[sortBy] - b[sortBy]);

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              site,
              period1: `${period1Start} → ${period1End}`,
              period2: `${period2Start} → ${period2End}`,
              dimension,
              sortedBy: sortBy,
              biggestDrops: sorted.slice(0, 20),
              biggestGains: sorted.slice(-10).reverse(),
            },
            null,
            2
          ),
        },
      ],
    };
  }
);

// ── Tool 3: top_opportunities ──────────────────────────────────────────────

server.tool(
  "top_opportunities",
  "Finds pages or queries with the highest improvement potential — high impressions, low CTR, or positions 4–20 (low-hanging fruit).",
  {
    startDate: z.string().describe("Start date YYYY-MM-DD"),
    endDate: z.string().describe("End date YYYY-MM-DD"),
    dimension: z.enum(["page", "query"]).default("page"),
    minImpressions: z.number().default(100).describe("Minimum impressions to be included"),
    rowLimit: z.number().default(500).describe("Rows to process"),
    siteUrl: z
      .string()
      .optional()
      .describe("Which property to query. Required when several sites are configured; call list_sites to see them."),
  },
  async ({ startDate, endDate, dimension, minImpressions, rowLimit, siteUrl }) => {
    const site = resolveSite(siteUrl);
    const rows = await fetchAnalytics(site, {
      startDate,
      endDate,
      dimensions: [dimension],
      rowLimit,
    });

    const filtered = rows.filter((r) => (r.impressions ?? 0) >= minImpressions);

    // Low-hanging fruit: positions 4–20 (on or near the first page, but not top 3)
    const nearFirstPage = filtered
      .filter((r) => r.position >= 4 && r.position <= 20)
      .sort((a, b) => b.impressions - a.impressions)
      .slice(0, 20)
      .map((r) => ({
        [dimension]: r.keys[0],
        position: r.position.toFixed(1),
        impressions: r.impressions,
        clicks: r.clicks,
        ctr: `${(r.ctr * 100).toFixed(2)}%`,
        opportunity: "Positions 4–20: a small ranking gain yields a big jump in clicks",
      }));

    // Low CTR: high impressions, few clicks
    const lowCtr = filtered
      .filter((r) => r.position <= 10 && r.ctr < 0.03)
      .sort((a, b) => b.impressions - a.impressions)
      .slice(0, 20)
      .map((r) => ({
        [dimension]: r.keys[0],
        position: r.position.toFixed(1),
        impressions: r.impressions,
        clicks: r.clicks,
        ctr: `${(r.ctr * 100).toFixed(2)}%`,
        opportunity: "Low CTR in top 10: improving the title/description should help",
      }));

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              site,
              period: `${startDate} → ${endDate}`,
              nearFirstPage,
              lowCtrInTop10: lowCtr,
            },
            null,
            2
          ),
        },
      ],
    };
  }
);

// ── Tool 4: page_details ───────────────────────────────────────────────────

server.tool(
  "page_details",
  "Returns a detailed breakdown of a specific page — its top queries and trend over time.",
  {
    pageUrl: z.string().describe("Full or partial page URL"),
    startDate: z.string().describe("Start date YYYY-MM-DD"),
    endDate: z.string().describe("End date YYYY-MM-DD"),
    siteUrl: z
      .string()
      .optional()
      .describe("Which property to query. Required when several sites are configured; call list_sites to see them."),
  },
  async ({ pageUrl, startDate, endDate, siteUrl }) => {
    const site = resolveSite(siteUrl);
    const [queryRows, dateRows] = await Promise.all([
      fetchAnalytics(site, {
        startDate,
        endDate,
        dimensions: ["query"],
        rowLimit: 30,
        dimensionFilterGroups: [{ filters: [{ dimension: "page", operator: "contains", expression: pageUrl }] }],
      }),
      fetchAnalytics(site, {
        startDate,
        endDate,
        dimensions: ["date"],
        rowLimit: 90,
        dimensionFilterGroups: [{ filters: [{ dimension: "page", operator: "contains", expression: pageUrl }] }],
      }),
    ]);

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              site,
              page: pageUrl,
              period: `${startDate} → ${endDate}`,
              topQueries: formatRows(queryRows, ["query"]),
              dailyTrend: formatRows(dateRows, ["date"]),
            },
            null,
            2
          ),
        },
      ],
    };
  }
);

// ── Tool 5: query_details ──────────────────────────────────────────────────

server.tool(
  "query_details",
  "Returns a breakdown of a specific query — which pages rank for it and how.",
  {
    query: z.string().describe("Search query or part of it"),
    startDate: z.string().describe("Start date YYYY-MM-DD"),
    endDate: z.string().describe("End date YYYY-MM-DD"),
    siteUrl: z
      .string()
      .optional()
      .describe("Which property to query. Required when several sites are configured; call list_sites to see them."),
  },
  async ({ query, startDate, endDate, siteUrl }) => {
    const site = resolveSite(siteUrl);
    const rows = await fetchAnalytics(site, {
      startDate,
      endDate,
      dimensions: ["page"],
      rowLimit: 25,
      dimensionFilterGroups: [{ filters: [{ dimension: "query", operator: "contains", expression: query }] }],
    });

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              site,
              query,
              period: `${startDate} → ${endDate}`,
              pages: formatRows(rows, ["page"]),
            },
            null,
            2
          ),
        },
      ],
    };
  }
);

// ── Tool 6: list_sites ─────────────────────────────────────────────────────

server.tool(
  "list_sites",
  "Lists the Search Console properties this server is configured to query. Call this when the user hasn't said which site to analyze and more than one is available.",
  {},
  async () => ({
    content: [
      {
        type: "text",
        text: JSON.stringify({ sites: configuredSites }, null, 2),
      },
    ],
  })
);

// ── Start ──────────────────────────────────────────────────────────────────

const transport = new StdioServerTransport();
await server.connect(transport);
