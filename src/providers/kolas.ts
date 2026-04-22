/**
 * KOLAS provider.
 *
 * Two upstream sources:
 *
 *   1. knab.go.kr (KATS National Accreditation Body portal) — public HTML
 *      search endpoint at /usr/inf/srh/InfoTestInsttSearchList.do. No API
 *      key required; we POST the form, parse the result table with cheerio.
 *      Category is selected via the `gbn` query parameter.
 *
 *   2. data.go.kr dataset 15054300 (산업통상자원부_기술표준통계_한국인정기구
 *      (KOLAS) 인정현황) — aggregate annual counts. Auto-API endpoint under
 *      apis.data.go.kr/B552584/... — requires a ServiceKey registered at
 *      https://data.go.kr.
 *
 * HTML scraping is, by its nature, fragile. We target stable DOM hooks
 * (table headers, anchor hrefs) and fall back to null fields on missed
 * selectors rather than throwing. If the KOLAS portal redesigns its
 * templates, `search_accredited_labs` and `get_lab_details` may need
 * selector updates — tracked as a known-fragility tradeoff for the v0.1
 * release.
 */

import { request } from "undici";
import * as cheerio from "cheerio";
import type {
  AccreditedLab,
  KolasCategory,
  LabDetails,
  ScopeEntry,
  AccreditationEvent,
  KolasStatistic,
  StatisticsResult,
  SearchAccreditedLabsInput,
  GetLabDetailsInput,
  GetKolasStatisticsInput,
} from "../types.js";

// --------------------------------------------------------------------------
// Constants
// --------------------------------------------------------------------------

const KNAB_BASE = "https://www.knab.go.kr";

/** Each KOLAS category has its own dedicated list page on knab.go.kr.
 *  These are the actual URL paths observed on the live portal (2026-04). */
const CATEGORY_LIST_PATH: Record<KolasCategory, string> = {
  TESTING: "/usr/inf/srh/InfoTestInsttSearchList.do",
  CALIBRATION: "/usr/inf/srh/InfoCrrcInsttSearchList.do",
  INSPECTION: "/usr/inf/srh/InfoInspectInsttSearchList.do",
  MEDICAL: "/usr/inf/srh/InfoMedicalInsttSearchList.do",
  REFERENCE: "/usr/inf/srh/InfoProductInsttSearchList.do",
  // portal uses "Profidency" — typo preserved intentionally
  PROFICIENCY: "/usr/inf/srh/InfoProfidencyInsttSearchList.do",
};

/** Detail-page paths (POST handlers, form-based). Observed from the
 *  `javascript:detail()` inline handler in the list pages. */
const CATEGORY_DETAIL_PATH: Record<KolasCategory, string> = {
  TESTING: "/usr/inf/srh/InfoTestInsttDetail.do",
  CALIBRATION: "/usr/inf/srh/InfoCrrcInsttDetail.do",
  INSPECTION: "/usr/inf/srh/InfoInspectInsttDetail.do",
  MEDICAL: "/usr/inf/srh/InfoMedicalInsttDetail.do",
  REFERENCE: "/usr/inf/srh/InfoProductInsttDetail.do",
  PROFICIENCY: "/usr/inf/srh/InfoProfidencyInsttDetail.do",
};

const DATAGOKR_BASE = "https://apis.data.go.kr/1360000/KolasStatusService";
/** KOLAS 인정현황 dataset (data.go.kr 15054300). */
const DATAGOKR_ENDPOINT = "/getKolasStatus";

const ACC_NO_PREFIX_TO_CATEGORY: Record<string, KolasCategory> = {
  KC: "CALIBRATION",
  KT: "TESTING",
  KI: "INSPECTION",
  KM: "MEDICAL",
  KR: "REFERENCE",
  KP: "PROFICIENCY",
};

const USER_AGENT =
  "kolas-mcp/0.1.0 (+https://github.com/vertical-mcp/kolas-mcp)";

// --------------------------------------------------------------------------
// HTTP helpers
// --------------------------------------------------------------------------

/** HTML GET against knab.go.kr. Follows redirects (KATS sites sit behind
 *  an L4 balancer that issues 302 on session creation). */
async function knabGet(pathname: string, params: Record<string, string>): Promise<string> {
  const url = new URL(`${KNAB_BASE}${pathname}`);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") {
      url.searchParams.set(k, v);
    }
  }
  const res = await request(url.toString(), {
    method: "GET",
    maxRedirections: 5,
    headers: {
      "user-agent": USER_AGENT,
      accept: "text/html,application/xhtml+xml",
      "accept-language": "ko-KR,ko;q=0.9,en;q=0.5",
    },
  });
  if (res.statusCode < 200 || res.statusCode >= 300) {
    throw new Error(`knab.go.kr HTTP ${res.statusCode} on ${pathname}`);
  }
  return await res.body.text();
}

/** HTML POST against knab.go.kr with url-encoded form body. The detail
 *  endpoints require a POST with `accredit`, `companyNo`, `accreditNo`
 *  — values extracted from the list page's `javascript:detail(...)`
 *  inline handler on each lab row. */
async function knabPost(
  pathname: string,
  form: Record<string, string>
): Promise<string> {
  const body = new URLSearchParams(form).toString();
  const res = await request(`${KNAB_BASE}${pathname}`, {
    method: "POST",
    maxRedirections: 5,
    headers: {
      "user-agent": USER_AGENT,
      accept: "text/html,application/xhtml+xml",
      "accept-language": "ko-KR,ko;q=0.9,en;q=0.5",
      "content-type": "application/x-www-form-urlencoded",
    },
    body,
  });
  if (res.statusCode < 200 || res.statusCode >= 300) {
    throw new Error(`knab.go.kr HTTP ${res.statusCode} on ${pathname}`);
  }
  return await res.body.text();
}

/** Portal's `accredit` numeric code (POST form field), per category. */
const CATEGORY_ACCREDIT_CODE: Record<KolasCategory, string> = {
  CALIBRATION: "01",
  TESTING: "02",
  INSPECTION: "03",
  MEDICAL: "04",
  REFERENCE: "05",
  PROFICIENCY: "06",
};

/** JSON GET against data.go.kr auto-API. Requires ServiceKey. */
async function datagokrGet<T = unknown>(
  endpoint: string,
  params: Record<string, string | number | undefined>
): Promise<T> {
  const key = process.env.KOLAS_SERVICE_KEY;
  if (!key) {
    throw new Error(
      "KOLAS_SERVICE_KEY not set. Register at https://data.go.kr, apply " +
        "for dataset 15054300 (KOLAS accreditation status), then set the " +
        "key via environment variable or MCP session config."
    );
  }
  const url = new URL(`${DATAGOKR_BASE}${endpoint}`);
  // data.go.kr uses `serviceKey` (camelCase, unencoded) by convention
  url.searchParams.set("serviceKey", key);
  url.searchParams.set("dataType", "JSON");
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") {
      url.searchParams.set(k, String(v));
    }
  }
  const res = await request(url.toString(), {
    method: "GET",
    maxRedirections: 5,
    headers: { "user-agent": USER_AGENT, accept: "application/json, */*" },
  });
  if (res.statusCode < 200 || res.statusCode >= 300) {
    throw new Error(`data.go.kr HTTP ${res.statusCode} on ${endpoint}`);
  }
  return (await res.body.json()) as T;
}

// --------------------------------------------------------------------------
// Parsing helpers
// --------------------------------------------------------------------------

function categoryFromAccNo(acc_no: string): KolasCategory | undefined {
  const prefix = acc_no.slice(0, 2).toUpperCase();
  return ACC_NO_PREFIX_TO_CATEGORY[prefix];
}

function clean(text: string | undefined | null): string | undefined {
  if (!text) return undefined;
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > 0 ? t : undefined;
}

function splitFields(text: string | undefined): string[] | undefined {
  const c = clean(text);
  if (!c) return undefined;
  // KOLAS lists scope fields with commas, slashes, or "·"
  return c
    .split(/[,，/·、]/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

// --------------------------------------------------------------------------
// search_accredited_labs
// --------------------------------------------------------------------------

export async function searchAccreditedLabs(
  input: SearchAccreditedLabsInput
): Promise<AccreditedLab[]> {
  const page = input.page ?? 1;
  const page_size = Math.min(input.page_size ?? 20, 50);

  // Each category has its own list URL. If ALL (or unspecified), we fan
  // out across the six categories in parallel and merge. For v0.1 we
  // cap ALL queries to page 1 only to avoid quadratic load on the portal.
  const categories: KolasCategory[] =
    !input.category || input.category === "ALL"
      ? (Object.keys(CATEGORY_LIST_PATH) as KolasCategory[])
      : [input.category as KolasCategory];

  const perCategoryPageSize =
    categories.length > 1 ? Math.max(5, Math.floor(page_size / categories.length)) : page_size;

  const perCategoryResults = await Promise.all(
    categories.map((cat) =>
      fetchCategoryList(cat, page, perCategoryPageSize, input.query).catch(
        (err) => {
          // A single category endpoint failing shouldn't tank the merge.
          // Log to stderr (MCP clients ignore it) and skip.
          console.error(`[kolas-mcp] ${cat} list failed: ${err}`);
          return [] as AccreditedLab[];
        }
      )
    )
  );

  // Flatten and, when merging multiple categories, cap total at page_size.
  const merged = perCategoryResults.flat();
  return categories.length > 1 ? merged.slice(0, page_size) : merged;
}

async function fetchCategoryList(
  category: KolasCategory,
  page: number,
  pageSize: number,
  query?: string
): Promise<AccreditedLab[]> {
  const path = CATEGORY_LIST_PATH[category];
  const html = await knabGet(path, {
    searchCondition: query ?? "",
    pageIndex: String(page),
    recordCountPerPage: String(pageSize),
  });

  const $ = cheerio.load(html);
  const labs: AccreditedLab[] = [];

  // The results table is the last <table> on the page whose header row
  // starts with "인정번호" (ACC.NO). Walk tables in order, pick the first
  // match.
  let resultsTable: cheerio.Cheerio<any> | undefined;
  $("table").each((_, tbl) => {
    const firstHeader = clean($(tbl).find("thead th").first().text()) ?? "";
    if (firstHeader.includes("인정번호")) {
      resultsTable = $(tbl);
      return false;
    }
    return undefined;
  });
  if (!resultsTable) return labs;

  // Columns: 인정번호 | 기관명 | 공인유효기간 | 시도 | 공인인정서 | 영문인정서
  resultsTable.find("tbody tr").each((_, row) => {
    const tds = $(row).find("td");
    if (tds.length < 2) return;
    const acc = clean($(tds[0]).text());
    const name = clean($(tds[1]).text());
    if (!acc || !name) return;

    const validPeriod = tds.length >= 3 ? clean($(tds[2]).text()) : undefined;
    const city = tds.length >= 4 ? clean($(tds[3]).text()) : undefined;

    // Portal shows "YYYY-MM-DD ~ YYYY-MM-DD" — expose the end date as
    // valid_until and keep the full string in `status` for transparency.
    let valid_until: string | undefined;
    if (validPeriod) {
      const m = validPeriod.match(/(\d{4}[-./]\d{2}[-./]\d{2})\s*(?:~|-)\s*(\d{4}[-./]\d{2}[-./]\d{2})/);
      if (m) valid_until = m[2].replace(/[./]/g, "-");
    }

    labs.push({
      accreditation_no: acc,
      lab_name: name,
      category,
      address: city,
      valid_until,
      status: validPeriod,
    });
  });

  return labs;
}

/** Capture `javascript:detail(accredit, companyNo, accreditNo)` arguments
 *  for each result row on the category list page, keyed by public
 *  accreditation number. Used by `getLabDetails` to resolve a public
 *  acc_no to the internal IDs the detail POST handler needs. */
async function lookupDetailIds(
  category: KolasCategory,
  acc_no: string
): Promise<{ accredit: string; companyNo: string; accreditNo: string } | undefined> {
  const path = CATEGORY_LIST_PATH[category];
  // Search by acc_no directly — the portal's `searchCondition` also
  // accepts partial matches. Use a generous page size because matching
  // is best-effort.
  const html = await knabGet(path, {
    searchCondition: acc_no,
    pageIndex: "1",
    recordCountPerPage: "50",
  });

  const $ = cheerio.load(html);
  let result: { accredit: string; companyNo: string; accreditNo: string } | undefined;

  $("table tbody tr").each((_, row) => {
    const tds = $(row).find("td");
    if (tds.length < 2) return;
    const rowAcc = clean($(tds[0]).text());
    if (rowAcc !== acc_no) return;

    // Pull onclick/href out of the lab-name anchor
    const link = $(tds[1]).find("a").first();
    const href = link.attr("href") ?? link.attr("onclick") ?? "";
    const m = href.match(
      /detail\(\s*['"]?(\d+)['"]?\s*,\s*['"]?(\d+)['"]?\s*,\s*['"]?(\d+)['"]?\s*\)/
    );
    if (m) {
      result = { accredit: m[1], companyNo: m[2], accreditNo: m[3] };
      return false;
    }
    return undefined;
  });

  return result;
}

// --------------------------------------------------------------------------
// get_lab_details
// --------------------------------------------------------------------------

export async function getLabDetails(
  input: GetLabDetailsInput
): Promise<LabDetails> {
  const category = categoryFromAccNo(input.accreditation_no) ?? "TESTING";
  // Two-step: (1) search list by public acc_no to recover internal IDs,
  // (2) POST the detail handler with those IDs.
  const ids = await lookupDetailIds(category, input.accreditation_no);
  if (!ids) {
    throw new Error(
      `Accreditation number '${input.accreditation_no}' not found on KOLAS ${category} list. ` +
        `The number may be retired, suspended, or in a different category.`
    );
  }

  const detailPath = CATEGORY_DETAIL_PATH[category];

  const html = await knabPost(detailPath, {
    accredit: ids.accredit,
    companyNo: ids.companyNo,
    accreditNo: ids.accreditNo,
  });
  const $ = cheerio.load(html);

  // Detail-page structure (observed 2026-04):
  //   <table class="grid">
  //     <tr><th>인정번호</th><td><strong>KC26-455</strong></td></tr>
  //     <tr>
  //       <th>기관명</th>
  //       <td>
  //         <strong>(주)디에이텍</strong>
  //         <table>    <!-- NESTED metadata table -->
  //           <tr><th>공인유효기간</th><td>2026-04-15 ~ 2030-04-14</td></tr>
  //           <tr><th>주소</th><td>...</td></tr>
  //           <tr><th>담당자</th><td>...</td></tr>
  //           <tr><th>전화 번호</th><td>...</td></tr>
  //           <tr><th>팩스 번호</th><td>...</td></tr>
  //           <tr><th>인정범위</th><td>...</td></tr>
  //         </table>
  //       </td>
  //     </tr>
  //   </table>
  //
  // We target the nested metadata table explicitly to avoid picking up
  // the outer `(주)디에이텍` name string when looking for sub-fields.
  const $outer = $("table.grid").first();
  const $orgCell = $outer.find("tr").eq(1).find("td").first();
  const labName = clean($orgCell.find("strong").first().text()) ?? "";
  const $meta = $orgCell.find("table").first();

  const metaPick = (label: string): string | undefined => {
    let value: string | undefined;
    $meta.find("th").each((_, el) => {
      const txt = clean($(el).text());
      if (txt === label || txt === label.replace(/\s+/g, "")) {
        value = clean($(el).next("td").text());
        return false;
      }
      return undefined;
    });
    return value;
  };

  const address = metaPick("주소") ?? metaPick("소재지");
  const phone = metaPick("전화 번호") ?? metaPick("전화번호") ?? metaPick("대표전화");
  const homepage = metaPick("홈페이지");
  const contact_person = metaPick("담당자") ?? metaPick("책임자");
  const email = metaPick("이메일") ?? metaPick("E-mail");
  const first_accredited =
    metaPick("최초인정일") ?? metaPick("최초 인정일");
  const validPeriod = metaPick("공인유효기간") ?? metaPick("유효기간");
  let valid_until: string | undefined;
  if (validPeriod) {
    const m = validPeriod.match(
      /(\d{4}[-./]\d{2}[-./]\d{2})\s*(?:~|-)\s*(\d{4}[-./]\d{2}[-./]\d{2})/
    );
    if (m) valid_until = m[2].replace(/[./]/g, "-");
  }
  const status = validPeriod;
  const accreditScope = metaPick("인정범위");

  // Scope table — second top-level <table> on the page. Columns vary by
  // category but generally include: 측정량/장비 | 분류번호 | 추가 하위항목 |
  // 측정범위 | 측정불확도 | 사용표준/시험방법 | 현장교정가능항목 | 인정범위.
  // Rows that span the full width (colspan) introduce field groups like
  // "▶ 화학분석" — treated as field separators and stored in `currentField`.
  const scope: ScopeEntry[] = [];
  // Scope table is the second top-level `table.grid` — the first is the
  // info block above. Root-level tables only (exclude the nested
  // $meta descendant).
  const $scopeTable = $("body > * table.grid, body table.grid")
    .filter((_, el) => !$(el).parents("table.grid").length)
    .eq(1);
  let currentField = accreditScope ?? "";
  if ($scopeTable.length > 0) {
    $scopeTable.find("tr").each((_, row) => {
      const cells = $(row).find("td");
      // Field-separator row (single cell with "▶")
      if (cells.length === 1) {
        const label = clean($(cells[0]).text());
        if (label) currentField = label.replace(/^[▶►▷\s]+/, "");
        return;
      }
      if (cells.length < 3) return;
      const equipment = clean($(cells[0]).text());
      if (!equipment) return;
      scope.push({
        field: currentField,
        sub_field: equipment,
        method: cells.length >= 6 ? clean($(cells[5]).text()) : undefined,
        range: cells.length >= 4 ? clean($(cells[3]).text()) : undefined,
        uncertainty:
          cells.length >= 5 ? clean($(cells[4]).text()) : undefined,
      });
    });
  }

  // Accreditation history isn't rendered on the public detail page — it
  // lives behind a separate "변경이력" modal that isn't reachable without
  // a session token. Left as a v0.2 feature.
  const history: AccreditationEvent[] = [];

  return {
    accreditation_no: input.accreditation_no,
    lab_name: labName ?? "",
    category,
    fields: scope.length > 0 ? [...new Set(scope.map((s) => s.field))] : undefined,
    first_accredited,
    valid_until,
    address,
    phone,
    homepage,
    status,
    scope: scope.length > 0 ? scope : undefined,
    contact_person,
    email,
    history: history.length > 0 ? history : undefined,
  };
}

// --------------------------------------------------------------------------
// get_kolas_statistics (data.go.kr 15054300)
// --------------------------------------------------------------------------

/** Map data.go.kr category column names to English. */
const CATEGORY_KO_TO_EN: Record<string, string> = {
  교정: "CALIBRATION",
  시험: "TESTING",
  검사: "INSPECTION",
  의료: "MEDICAL",
  "의료시험": "MEDICAL",
  표준물질: "REFERENCE",
  "표준물질생산": "REFERENCE",
  숙련도: "PROFICIENCY",
  "숙련도시험": "PROFICIENCY",
};

function toEnglishCategory(ko: string): string {
  for (const [k, en] of Object.entries(CATEGORY_KO_TO_EN)) {
    if (ko.includes(k)) return en;
  }
  return ko;
}

export async function getKolasStatistics(
  input: GetKolasStatisticsInput
): Promise<StatisticsResult> {
  const params: Record<string, string | number> = {
    pageNo: 1,
    numOfRows: 200,
  };
  if (input.year) params.year = input.year;

  const body = await datagokrGet<{
    response?: {
      header?: { resultCode?: string; resultMsg?: string };
      body?: {
        items?: { item?: Array<Record<string, string | number>> };
        totalCount?: number;
      };
    };
  }>(DATAGOKR_ENDPOINT, params);

  const items = body.response?.body?.items?.item ?? [];
  const records: KolasStatistic[] = [];

  for (const it of items) {
    const year = String(it.year ?? it.stdYear ?? it.yyyy ?? "").slice(0, 4);
    const cat_ko = String(it.category ?? it.categoryNm ?? it.gbn ?? "");
    const cat_en = toEnglishCategory(cat_ko);
    const count = Number(it.count ?? it.cnt ?? it.totalCnt ?? 0);
    if (input.category && input.category !== "ALL") {
      if (cat_en !== input.category) continue;
    }
    records.push({ year, category_ko: cat_ko, category_en: cat_en, count });
  }

  return {
    year_filter: input.year ?? "ALL",
    records,
    source: {
      portal: "https://www.data.go.kr/data/15054300/fileData.do",
      dataset_id: "15054300",
    },
  };
}
