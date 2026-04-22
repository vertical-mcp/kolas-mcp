/**
 * Unified KOLAS schemas.
 *
 * KOLAS (Korean Laboratory Accreditation Scheme) is the national accreditation
 * body under KATS (국가기술표준원, Korean Agency for Technology and Standards).
 * It accredits six categories of conformity-assessment bodies:
 *
 *   - 교정기관 (Calibration, ISO/IEC 17025)
 *   - 시험기관 (Testing, ISO/IEC 17025)
 *   - 검사기관 (Inspection, ISO/IEC 17020)
 *   - 의료시험기관 (Medical Testing, ISO 15189)
 *   - 표준물질생산기관 (Reference Material Producer, ISO 17034)
 *   - 숙련도시험운영기관 (Proficiency Testing Provider, ISO/IEC 17043)
 *
 * Public search portals:
 *   - https://www.knab.go.kr  (KATS National Accreditation Body portal)
 *   - https://www.kasto.or.kr (Korean Metrology Measurement Association,
 *     operates the calibration-lab search on behalf of KOLAS)
 */

// --------------------------------------------------------------------------
// Lab types
// --------------------------------------------------------------------------

/** Six KOLAS accreditation categories. */
export type KolasCategory =
  | "CALIBRATION"     // 교정기관
  | "TESTING"         // 시험기관
  | "INSPECTION"      // 검사기관
  | "MEDICAL"         // 의료시험기관
  | "REFERENCE"       // 표준물질생산기관 (ISO 17034)
  | "PROFICIENCY";    // 숙련도시험운영기관

/** Summary result from the KOLAS search portal. */
export interface AccreditedLab {
  /** KOLAS accreditation number, e.g. "KT001" or "KC123". First two letters
   *  encode the category (KT=testing, KC=calibration, KI=inspection,
   *  KM=medical, KR=reference material, KP=proficiency testing). */
  accreditation_no: string;
  /** Lab / organization name (Korean). */
  lab_name: string;
  /** Category of accreditation. */
  category: KolasCategory;
  /** Fields / scope of accreditation (e.g. ["기계", "전자파", "화학"]). */
  fields?: string[];
  /** Initial accreditation date (YYYY-MM-DD). */
  first_accredited?: string;
  /** Current accreditation validity end (YYYY-MM-DD). */
  valid_until?: string;
  /** Physical address (Korean). */
  address?: string;
  /** Public telephone number, if listed. */
  phone?: string;
  /** Homepage URL, if listed. */
  homepage?: string;
  /** Current accreditation status (e.g. "유효", "일시정지", "취소"). */
  status?: string;
}

/** Full detail record (superset of AccreditedLab). */
export interface LabDetails extends AccreditedLab {
  /** Detailed scope entries: each entry maps a field to specific capabilities. */
  scope?: ScopeEntry[];
  /** Contact person for accreditation. */
  contact_person?: string;
  /** Email, if listed. */
  email?: string;
  /** Accreditation history events. */
  history?: AccreditationEvent[];
}

export interface ScopeEntry {
  /** Main field (e.g. "기계" / "전기·전자"). */
  field: string;
  /** Sub-field or measurement range. */
  sub_field?: string;
  /** Measurement method / standard reference. */
  method?: string;
  /** Measurement range (e.g. "0-100 N"). */
  range?: string;
  /** Best measurement capability (CMC) / uncertainty. */
  uncertainty?: string;
}

export interface AccreditationEvent {
  /** Event date (YYYY-MM-DD). */
  date: string;
  /** Event type (e.g. "최초인정", "갱신", "확장", "일시정지", "취소"). */
  event_type: string;
  /** Free-text description. */
  note?: string;
}

// --------------------------------------------------------------------------
// Statistics
// --------------------------------------------------------------------------

/** Annual KOLAS accreditation count record (from data.go.kr 15054300). */
export interface KolasStatistic {
  /** Report year (e.g. "2023"). */
  year: string;
  /** Category name (Korean). */
  category_ko: string;
  /** Category name (English). */
  category_en: string;
  /** Number of accredited organizations in that category for that year. */
  count: number;
}

export interface StatisticsResult {
  /** Year requested (or "ALL" if no year filter). */
  year_filter: string;
  /** Individual year+category records. */
  records: KolasStatistic[];
  /** Data source metadata. */
  source: {
    portal: string;
    dataset_id: string;
    last_updated?: string;
  };
}

// --------------------------------------------------------------------------
// Tool input schemas
// --------------------------------------------------------------------------

export interface SearchAccreditedLabsInput {
  /** Free-text query matching lab name, scope, or address. Optional. */
  query?: string;
  /** Filter by accreditation category. Optional — defaults to all. */
  category?: KolasCategory | "ALL";
  /** Page number (1-based). */
  page?: number;
  /** Results per page (default 20, max 50). */
  page_size?: number;
}

export interface GetLabDetailsInput {
  /** KOLAS accreditation number, e.g. "KT001". */
  accreditation_no: string;
}

export interface GetKolasStatisticsInput {
  /** Year filter (YYYY). Omit to return all available years. */
  year?: string;
  /** Filter by category. Omit for all categories. */
  category?: KolasCategory | "ALL";
}
