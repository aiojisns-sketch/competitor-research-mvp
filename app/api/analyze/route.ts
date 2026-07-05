import { NextResponse } from "next/server";
import OpenAI from "openai";
import { ApifyClient } from "apify-client";
import { createClient } from "@supabase/supabase-js";
import { z } from "zod";

const requestSchema = z.object({
  companyName: z.string().min(1),
  region: z.string().min(1),
  industry: z.string().min(1),
  researchGoal: z.enum(["求人改善", "価格改善", "口コミ改善", "競合調査"]),
});

type AnalyzeRequest = z.infer<typeof requestSchema>;

type NormalizedCompetitor = {
  name: string;
  address?: string;
  websiteUrl?: string;
  mapsUrl?: string;
  rating?: number;
  reviewCount?: number;
  reviews?: string[];
  businessInfo?: string;
  priceHints?: string[];
  wageHints?: WageHint[];
  recruitmentExtracts?: RecruitmentExtract[];
  source: "apify";
};

type WageHint = {
  amountText: string;
  sourceTitle?: string;
  sourceUrl?: string;
  sourceType: "official_site" | "job_board" | "unknown";
};

type RecruitmentExtract = {
  company_name: string | null;
  job_title: string | null;
  employment_type: string | null;
  hourly_wage: string | null;
  monthly_salary: string | null;
  annual_salary: string | null;
  benefits: string | null;
  working_hours: string | null;
  holidays: string | null;
  source_url: string;
  extracted_text_summary: string | null;
};

type Analysis = {
  summary: string;
  competitorsOverview: string;
  priceAndWageEstimate: string;
  positiveReviewTrends: string[];
  negativeReviewTrends: string[];
  gapFromOwnCompany: string[];
  priorities: Array<{ title: string; reason: string; impact: string }>;
  immediateActions: string[];
  cautions: string[];
};

type ApifyGoogleMapsItem = {
  title?: unknown;
  name?: unknown;
  address?: unknown;
  website?: unknown;
  websiteUrl?: unknown;
  url?: unknown;
  placeUrl?: unknown;
  totalScore?: unknown;
  rating?: unknown;
  reviewsCount?: unknown;
  reviewCount?: unknown;
  reviews?: unknown;
  price?: unknown;
  menu?: unknown;
  categoryName?: unknown;
  categories?: unknown;
  openingHours?: unknown;
  openingHoursText?: unknown;
  additionalInfo?: unknown;
  description?: unknown;
};

const APIFY_GOOGLE_MAPS_ACTOR = "compass/crawler-google-places";
const APIFY_GOOGLE_SEARCH_ACTOR = "apify/google-search-scraper";
const APIFY_WEBSITE_CONTENT_CRAWLER_ACTOR = "apify/website-content-crawler";
const CACHE_VERSION = "apify-maps-recruitment-pages-v3";

export async function POST(request: Request) {
  try {
    const input = requestSchema.parse(await request.json());
    const cached = await findCachedAnalysis(input);

    if (cached) {
      return NextResponse.json({
        competitors: cached.competitors,
        analysis: cached.analysis,
        saved: true,
        recordId: cached.id,
        mode: "cache",
      });
    }

    const competitors = await collectCompetitorsWithApify(input);

    if (competitors.length === 0) {
      return NextResponse.json({ error: "地域・業種・会社名をより具体的にしてください" }, { status: 404 });
    }

    const analysis = await buildAnalysis(input, competitors);
    const saved = await saveToSupabase(input, competitors, analysis);

    return NextResponse.json({
      competitors,
      analysis,
      saved: Boolean(saved?.id),
      recordId: saved?.id,
      mode: "apify",
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: "入力内容を確認してください" }, { status: 400 });
    }

    if (error instanceof AppError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }

    console.error(error);
    return NextResponse.json({ error: "情報収集に失敗しました。検索条件を見直してください" }, { status: 500 });
  }
}

type CachedAnalysis = {
  id: string;
  competitors: NormalizedCompetitor[];
  analysis: Analysis;
};

class AppError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
  }
}

async function collectCompetitorsWithApify(input: AnalyzeRequest): Promise<NormalizedCompetitor[]> {
  const token = process.env.APIFY_TOKEN;

  if (!token) {
    throw new AppError("APIFY_TOKEN が未設定です。.env.local に APIFY_TOKEN を設定してください。", 500);
  }

  try {
    const client = new ApifyClient({ token });
    const runInput = {
      searchStringsArray: [input.industry, `${input.companyName} ${input.industry}`],
      locationQuery: input.region,
      maxCrawledPlacesPerSearch: 8,
      language: "ja",
      maxReviews: 5,
      reviewsSort: "newest",
      reviewsOrigin: "all",
      maxQuestions: 0,
      maxImages: 0,
      scrapeReviewsPersonalData: false,
      scrapeImageAuthors: false,
      scrapeSocialMediaProfiles: {
        facebooks: false,
        instagrams: false,
        youtubes: false,
        tiktoks: false,
        twitters: false,
      },
      maximumLeadsEnrichmentRecords: 0,
    };

    const run = await client.actor(APIFY_GOOGLE_MAPS_ACTOR).call(runInput, { waitSecs: 120 });
    const datasetId = run.defaultDatasetId;

    if (!datasetId) {
      throw new Error("Apify run did not return a dataset ID.");
    }

    const { items } = await client.dataset(datasetId).listItems({ clean: true, limit: 20 });
    const competitors = normalizeApifyItems(items as ApifyGoogleMapsItem[], input).slice(0, 10);
    return enrichCompetitorsWithWageHints(client, input, competitors);
  } catch (error) {
    console.error("Apify collection failed", error);
    throw new AppError("情報収集に失敗しました。検索条件を見直してください", 502);
  }
}

async function enrichCompetitorsWithWageHints(
  client: ApifyClient,
  input: AnalyzeRequest,
  competitors: NormalizedCompetitor[],
): Promise<NormalizedCompetitor[]> {
  const targets = competitors.slice(0, 5);
  if (targets.length === 0) return competitors;

  try {
    const queries = targets
      .map((competitor) => [`"${competitor.name}" ${input.region} 求人 時給`, `"${competitor.name}" 採用 給与`])
      .flat();
    const run = await client.actor(APIFY_GOOGLE_SEARCH_ACTOR).call(
      {
        queries: queries.join("\n"),
        maxPagesPerQuery: 1,
        countryCode: "jp",
        languageCode: "ja",
        mobileResults: false,
        includeUnfilteredResults: false,
        saveHtml: false,
        saveHtmlToKeyValueStore: false,
        maximumLeadsEnrichmentRecords: 0,
      },
      { waitSecs: 90 },
    );

    if (!run.defaultDatasetId) return competitors;

    const { items } = await client.dataset(run.defaultDatasetId).listItems({ clean: true, limit: 80 });
    const searchResults = normalizeGoogleSearchItems(items);

    const withWages = competitors.map((competitor) => {
      const relatedResults = searchResults.filter((result) => isRelatedSearchResult(competitor, result));
      const wageHints = extractWageHintsFromSearchResults(relatedResults).slice(0, 6);

      return wageHints.length > 0
        ? {
            ...competitor,
            wageHints,
          }
        : competitor;
    });

    return enrichCompetitorsWithOfficialRecruitment(client, withWages, searchResults);
  } catch (error) {
    console.error("Apify wage collection failed; continuing without wage hints", error);
    return competitors;
  }
}

async function enrichCompetitorsWithOfficialRecruitment(
  client: ApifyClient,
  competitors: NormalizedCompetitor[],
  searchResults: SearchResult[],
): Promise<NormalizedCompetitor[]> {
  const candidates = competitors
    .map((competitor) => ({
      competitor,
      urls: findRecruitmentPageUrls(competitor, searchResults),
    }))
    .filter((item) => item.urls.length > 0)
    .slice(0, 5);

  const urls = candidates.flatMap((item) => item.urls);
  if (urls.length === 0) return competitors;

  try {
    const run = await client.actor(APIFY_WEBSITE_CONTENT_CRAWLER_ACTOR).call(
      {
        startUrls: urls.map((url) => ({ url })),
        crawlerType: "playwright:adaptive",
        maxCrawlDepth: 0,
        maxCrawlPages: urls.length,
        maxResults: urls.length,
        saveMarkdown: true,
        saveHtml: false,
        saveHtmlAsFile: false,
        saveFiles: false,
        useSitemaps: false,
      },
      { waitSecs: 120 },
    );

    if (!run.defaultDatasetId) return competitors;

    const { items } = await client.dataset(run.defaultDatasetId).listItems({ clean: true, limit: urls.length });
    const crawledPages = normalizeWebsiteContentItems(items);

    return competitors.map((competitor) => {
      const extracts = crawledPages
        .filter((page) => candidates.some((candidate) => candidate.competitor.name === competitor.name && pageMatchesCandidateUrls(page, candidate.urls)))
        .map((page) => extractRecruitmentJson(competitor, page));
      const officialWageHints = extracts.flatMap(recruitmentExtractToWageHints);
      const wageHints = mergeWageHints([...(competitor.wageHints ?? []), ...officialWageHints]);

      return extracts.length > 0
        ? {
            ...competitor,
            recruitmentExtracts: extracts,
            wageHints,
          }
        : competitor;
    });
  } catch (error) {
    console.error("Apify website content crawl failed; continuing without official recruitment extracts", error);
    return competitors;
  }
}

function normalizeApifyItems(items: ApifyGoogleMapsItem[], input: AnalyzeRequest): NormalizedCompetitor[] {
  const seen = new Set<string>();

  return items
    .map((item) => normalizeApifyItem(item))
    .filter((item): item is NormalizedCompetitor => Boolean(item?.name))
    .filter((item) => !item.name.includes(input.companyName))
    .filter((item) => {
      const key = `${item.name}-${item.address ?? ""}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

function normalizeApifyItem(item: ApifyGoogleMapsItem): NormalizedCompetitor | null {
  const name = firstString(item.title, item.name);
  if (!name) return null;

  const reviews = normalizeReviews(item.reviews);
  const businessInfo = [
    firstString(item.categoryName),
    normalizeCategories(item.categories),
    normalizeOpeningHours(item.openingHours) || firstString(item.openingHoursText),
    firstString(item.description),
    normalizeAdditionalInfo(item.additionalInfo),
  ]
    .filter(Boolean)
    .join(" / ");

  const priceHints = extractPriceHints([item.price, item.menu, item.description, item.additionalInfo, item.reviews].map(toSearchableText).join(" "));

  return {
    name,
    address: firstString(item.address),
    websiteUrl: firstString(item.website, item.websiteUrl),
    mapsUrl: firstString(item.url, item.placeUrl),
    rating: firstNumber(item.totalScore, item.rating),
    reviewCount: firstNumber(item.reviewsCount, item.reviewCount),
    reviews,
    businessInfo: businessInfo || undefined,
    priceHints,
    source: "apify",
  };
}

function normalizeReviews(value: unknown): string[] {
  if (!Array.isArray(value)) return [];

  return value
    .map((review) => {
      if (typeof review === "string") return review;
      if (!isRecord(review)) return "";
      return firstString(review.text, review.textTranslated, review.reviewText, review.comment, review.snippet) ?? "";
    })
    .map((review) => review.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .slice(0, 5);
}

function normalizeCategories(value: unknown): string {
  if (!Array.isArray(value)) return "";
  return value.map((item) => firstString(item)).filter(Boolean).join(", ");
}

function normalizeOpeningHours(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map((item) => toSearchableText(item)).filter(Boolean).join(" / ");
  if (!isRecord(value)) return "";

  return Object.entries(value)
    .map(([day, hours]) => `${day}: ${toSearchableText(hours)}`)
    .join(" / ");
}

function normalizeAdditionalInfo(value: unknown): string {
  if (!value) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map((item) => toSearchableText(item)).filter(Boolean).join(" / ");
  if (!isRecord(value)) return "";

  return Object.entries(value)
    .map(([key, detail]) => `${key}: ${toSearchableText(detail)}`)
    .join(" / ");
}

function extractPriceHints(text: string): string[] {
  const normalized = text.replace(/\s+/g, " ");
  const matches = normalized.match(/(?:時給|月給|年収|料金|価格|税込|税別|コース|メニュー|¥|￥|\$)?\s?[0-9０-９,，.]+(?:円|万円|yen|\/h|\/時間|〜|~|-|–)?(?:[0-9０-９,，.]+)?(?:円|万円)?/gi);
  return Array.from(new Set(matches?.map((item) => item.trim()).filter((item) => /\d|[０-９]/.test(item)) ?? [])).slice(0, 6);
}

type SearchResult = {
  query?: string;
  title: string;
  url: string;
  description: string;
};

function normalizeGoogleSearchItems(items: unknown[]): SearchResult[] {
  return items.flatMap((item) => {
    if (!isRecord(item)) return [];
    const query = firstString(item.searchQuery, item.query, item.keyword);
    const nested = item.organicResults ?? item.organic_results ?? item.results;

    if (Array.isArray(nested)) {
      return nested.map((result) => normalizeSearchResult(result, query)).filter((result): result is SearchResult => Boolean(result));
    }

    const result = normalizeSearchResult(item, query);
    return result ? [result] : [];
  });
}

function normalizeSearchResult(value: unknown, query?: string): SearchResult | null {
  if (!isRecord(value)) return null;

  const title = firstString(value.title, value.name);
  const url = firstString(value.url, value.link, value.displayedUrl);
  const description = firstString(value.description, value.snippet, value.text) ?? "";

  if (!title || !url) return null;

  return {
    query,
    title,
    url,
    description,
  };
}

function isRelatedSearchResult(competitor: NormalizedCompetitor, result: SearchResult): boolean {
  const targetName = normalizeCacheText(competitor.name, "company");
  const haystack = normalizeCacheText(`${result.query ?? ""} ${result.title} ${result.description} ${result.url}`, "company");
  const nameHit = targetName.length >= 4 && haystack.includes(targetName);
  const jobHit = /求人|採用|時給|給与|パート|アルバイト|募集|indeed|求人ボックス|タウンワーク|バイトル|スタンバイ|ジョブメドレー|ハローワーク/i.test(
    `${result.title} ${result.description} ${result.url}`,
  );

  return nameHit && jobHit;
}

function extractWageHintsFromSearchResults(results: SearchResult[]): WageHint[] {
  const seen = new Set<string>();
  const hints: WageHint[] = [];

  for (const result of results) {
    const text = `${result.title} ${result.description}`.replace(/\s+/g, " ");
    if (!hasWageContext(text)) continue;
    const amounts = extractWageAmounts(text);

    for (const amountText of amounts) {
      const key = `${amountText}-${result.url}`;
      if (seen.has(key)) continue;
      seen.add(key);
      hints.push({
        amountText,
        sourceTitle: result.title,
        sourceUrl: result.url,
        sourceType: classifyWageSource(result.url),
      });
    }
  }

  return hints;
}

function findRecruitmentPageUrls(competitor: NormalizedCompetitor, results: SearchResult[]): string[] {
  const officialHost = getHostname(competitor.websiteUrl);
  const seen = new Set<string>();
  const related = results.filter((result) => isRelatedSearchResult(competitor, result));
  const officialUrls = related.filter((result) => isOfficialRecruitmentResult(result, officialHost)).map((result) => result.url);
  const jobBoardUrls = related.filter(isJobBoardRecruitmentResult).map((result) => result.url);

  return [...officialUrls.slice(0, 1), ...jobBoardUrls.slice(0, 1)]
    .filter((url) => {
      if (seen.has(url)) return false;
      seen.add(url);
      return true;
    });
}

function isOfficialRecruitmentResult(result: SearchResult, officialHost?: string): boolean {
  const text = `${result.title} ${result.description} ${result.url}`;
  const host = getHostname(result.url);
  const looksRecruitment = /採用|求人|募集|recruit|career|entry|job/i.test(text);
  const isJobBoard = classifyWageSource(result.url) === "job_board";
  const matchesOfficialHost = officialHost && host ? host === officialHost || host.endsWith(`.${officialHost}`) : false;
  const looksOfficialPath = /recruit|career|採用|求人|募集|entry|jobs?/i.test(result.url);

  return looksRecruitment && !isJobBoard && (matchesOfficialHost || looksOfficialPath);
}

function isJobBoardRecruitmentResult(result: SearchResult): boolean {
  const text = `${result.title} ${result.description} ${result.url}`;
  return classifyWageSource(result.url) === "job_board" && /求人|採用|募集|時給|給与|月給|年収|パート|アルバイト|正社員/i.test(text);
}

function pageMatchesCandidateUrls(page: CrawledPage, urls: string[]): boolean {
  const pageUrl = normalizeUrlForComparison(page.url);
  const pageHost = getHostname(page.url);

  return urls.some((url) => {
    const candidateUrl = normalizeUrlForComparison(url);
    const candidateHost = getHostname(url);
    return pageUrl === candidateUrl || Boolean(pageHost && candidateHost && pageHost === candidateHost);
  });
}

type CrawledPage = {
  url: string;
  title?: string;
  text: string;
};

function normalizeWebsiteContentItems(items: unknown[]): CrawledPage[] {
  return items
    .map((item): CrawledPage | null => {
      if (!isRecord(item)) return null;
      const url = firstString(item.url, item.loadedUrl, item.canonicalUrl, item.sourceUrl);
      const text = firstString(item.markdown, item.text, item.textContent, item.content) ?? "";
      if (!url || !text) return null;
      const title = firstString(item.title);

      return {
        url,
        ...(title ? { title } : {}),
        text: cleanExtractedText(text),
      };
    })
    .filter((item): item is CrawledPage => Boolean(item));
}

function extractRecruitmentJson(competitor: NormalizedCompetitor, page: CrawledPage): RecruitmentExtract {
  const text = page.text;
  const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);

  return {
    company_name: competitor.name || null,
    job_title: findNearbyValue(lines, /(職種|募集職種|仕事内容|職務内容|job title)/i) ?? inferJobTitle(page.title, lines),
    employment_type: findFirstMatch(text, /(正社員|契約社員|派遣社員|パート|アルバイト|非常勤|業務委託)/),
    hourly_wage: findFirstMatch(text, /時給\s*[¥￥]?\s*(?:\d{3,4}|\d{1,2},\d{3})\s*円?(?:\s*[〜~～-]\s*[¥￥]?\s*(?:\d{3,4}|\d{1,2},\d{3})\s*円?)?/),
    monthly_salary: findFirstMatch(text, /月給\s*[¥￥]?\s*(?:\d{1,2}(?:\.\d)?\s*万円|\d{5,6}(?:,\d{3})?\s*円)(?:\s*[〜~～-]\s*[¥￥]?\s*(?:\d{1,2}(?:\.\d)?\s*万円|\d{5,6}(?:,\d{3})?\s*円))?/),
    annual_salary: findFirstMatch(text, /年収\s*[¥￥]?\s*(?:\d{2,4}(?:\.\d)?\s*万円|\d{6,8}(?:,\d{3})?\s*円)(?:\s*[〜~～-]\s*[¥￥]?\s*(?:\d{2,4}(?:\.\d)?\s*万円|\d{6,8}(?:,\d{3})?\s*円))?/),
    benefits: findNearbyValue(lines, /(待遇|福利厚生|手当|社会保険|benefit)/i),
    working_hours: findNearbyValue(lines, /(勤務時間|就業時間|営業時間|working hours|hours)/i),
    holidays: findNearbyValue(lines, /(休日|休暇|定休日|holiday|休み)/i),
    source_url: page.url,
    extracted_text_summary: summarizeRecruitmentText(lines),
  };
}

function recruitmentExtractToWageHints(extract: RecruitmentExtract): WageHint[] {
  const hints: WageHint[] = [];

  for (const amount of [extract.hourly_wage, extract.monthly_salary, extract.annual_salary]) {
    if (!amount) continue;

    const amountText = normalizeWageAmount(amount);
    if (!isPlausibleWageAmount(amountText)) continue;

    hints.push({
      amountText,
      sourceUrl: extract.source_url,
      sourceType: classifyWageSource(extract.source_url),
      ...(extract.job_title ? { sourceTitle: extract.job_title } : {}),
    });
  }

  return hints;
}

function mergeWageHints(hints: WageHint[]): WageHint[] {
  const seen = new Set<string>();

  return hints.filter((hint) => {
    const key = `${normalizeWageAmount(hint.amountText)}-${hint.sourceUrl ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function extractWageAmounts(text: string): string[] {
  const normalized = text.normalize("NFKC").replace(/\s+/g, " ");
  const hourlyAmount = String.raw`(?:\d{3,4}|\d{1,2},\d{3})`;
  const patterns = [
    new RegExp(String.raw`時給\s*[¥￥]?\s*${hourlyAmount}\s*円?(?:\s*[〜~～-]\s*[¥￥]?\s*${hourlyAmount}\s*円?)?`, "g"),
    new RegExp(String.raw`給与[:：]?\s*時給\s*[¥￥]?\s*${hourlyAmount}\s*円?(?:\s*[〜~～-]\s*[¥￥]?\s*${hourlyAmount}\s*円?)?`, "g"),
    /月給\s*[¥￥]?\s*(?:\d{1,2}(?:\.\d)?\s*万円|\d{5,6}(?:,\d{3})?\s*円)(?:\s*[〜~～-]\s*[¥￥]?\s*(?:\d{1,2}(?:\.\d)?\s*万円|\d{5,6}(?:,\d{3})?\s*円))?/g,
    /年収\s*[¥￥]?\s*(?:\d{2,4}(?:\.\d)?\s*万円|\d{6,8}(?:,\d{3})?\s*円)(?:\s*[〜~～-]\s*[¥￥]?\s*(?:\d{2,4}(?:\.\d)?\s*万円|\d{6,8}(?:,\d{3})?\s*円))?/g,
  ];

  const amounts = patterns.flatMap((pattern) => normalized.match(pattern) ?? []).map((match) => normalizeWageAmount(match)).filter(isPlausibleWageAmount);
  return dedupeWageAmounts(amounts).slice(0, 8);
}

function hasWageContext(text: string): boolean {
  return /時給|月給|年収|給与|給料|待遇|募集要項|求人|採用|パート|アルバイト|非常勤|正社員|契約社員/.test(text);
}

function normalizeWageAmount(value: string): string {
  return value
    .normalize("NFKC")
    .replace(/^給与[:：]?/, "")
    .replace(/\s+/g, "")
    .replace(/[~～-]/g, "〜")
    .replace(/￥/g, "¥")
    .trim();
}

function isPlausibleWageAmount(value: string): boolean {
  const numbers = value.match(/\d[\d,]*(?:\.\d)?/g)?.map((number) => Number(number.replace(/,/g, ""))) ?? [];
  if (numbers.length === 0) return false;

  if (value.includes("時給")) {
    return numbers.every((number) => number >= 800 && number <= 10000);
  }

  if (value.includes("月給")) {
    if (value.includes("万円")) return numbers.every((number) => number >= 10 && number <= 200);
    return numbers.every((number) => number >= 100000 && number <= 2000000);
  }

  if (value.includes("年収")) {
    if (value.includes("万円")) return numbers.every((number) => number >= 100 && number <= 3000);
    return numbers.every((number) => number >= 1000000 && number <= 30000000);
  }

  return false;
}

function dedupeWageAmounts(values: string[]): string[] {
  const seen = new Set<string>();
  return values.filter((value) => {
    const key = value.replace(/[¥,円]/g, "");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function classifyWageSource(url: string): WageHint["sourceType"] {
  if (/indeed|求人ボックス|kyujinbox|townwork|タウンワーク|baitoru|バイトル|stanby|スタンバイ|job-medley|ジョブメドレー|hellowork|ハローワーク/i.test(url)) {
    return "job_board";
  }

  return "official_site";
}

function cleanExtractedText(text: string): string {
  return text
    .replace(/\r/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim()
    .slice(0, 12000);
}

function findNearbyValue(lines: string[], labelPattern: RegExp): string | null {
  const index = lines.findIndex((line) => labelPattern.test(line));
  if (index < 0) return null;

  const collected = lines
    .slice(index, index + 4)
    .map((line) => line.replace(labelPattern, "").replace(/^[:：\-\s]+/, "").trim())
    .filter(Boolean)
    .join(" / ");

  return collected || null;
}

function findFirstMatch(text: string, pattern: RegExp): string | null {
  const match = text.normalize("NFKC").match(pattern);
  return match ? normalizeWageAmount(match[0]) : null;
}

function inferJobTitle(title: string | undefined, lines: string[]): string | null {
  const candidate = [title, ...lines.slice(0, 8)].find((line) => line && /(求人|採用|募集|スタッフ|職|正社員|パート|アルバイト)/.test(line));
  return candidate?.slice(0, 80) ?? null;
}

function summarizeRecruitmentText(lines: string[]): string | null {
  const important = lines.filter((line) => /(給与|時給|月給|年収|勤務時間|休日|福利厚生|待遇|募集|職種|雇用)/.test(line)).slice(0, 8);
  const summary = important.length > 0 ? important.join(" / ") : lines.slice(0, 5).join(" / ");
  return summary ? summary.slice(0, 500) : null;
}

function getHostname(url: string | undefined): string | undefined {
  if (!url) return undefined;

  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return undefined;
  }
}

function normalizeUrlForComparison(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    parsed.search = "";
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return url.replace(/[?#].*$/, "").replace(/\/$/, "");
  }
}

async function buildAnalysis(input: AnalyzeRequest, competitors: NormalizedCompetitor[]): Promise<Analysis> {
  if (!process.env.OPENAI_API_KEY) {
    return fallbackAnalysis(input, competitors);
  }

  try {
    const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
    const completion = await openai.chat.completions.create({
      model: process.env.OPENAI_MODEL || "gpt-4o-mini",
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content:
            "あなたは中小企業向けの競合調査コンサルタントです。Google Mapsの競合・口コミデータだけを根拠に、推測と事実を分けて日本語JSONで返します。",
        },
        {
          role: "user",
          content: JSON.stringify({
            instruction:
              "summary, competitorsOverview, priceAndWageEstimate, positiveReviewTrends, negativeReviewTrends, gapFromOwnCompany, priorities, immediateActions, cautions を返してください。prioritiesは3件で title, reason, impact を含める。immediateActionsは3件。wageHintsがある場合は時給・月給の推定に反映し、なければ求人検索で未検出と明記してください。",
            input,
            normalizedCompetitors: competitors,
          }),
        },
      ],
    });

    const content = completion.choices[0]?.message.content ?? "";
    return analysisSchema.parse(JSON.parse(content));
  } catch (error) {
    console.error("OpenAI analysis failed; falling back to local analysis", error);
    return fallbackAnalysis(input, competitors);
  }
}

const analysisSchema = z.object({
  summary: z.string(),
  competitorsOverview: z.string(),
  priceAndWageEstimate: z.string(),
  positiveReviewTrends: z.array(z.string()),
  negativeReviewTrends: z.array(z.string()),
  gapFromOwnCompany: z.array(z.string()),
  priorities: z.array(z.object({ title: z.string(), reason: z.string(), impact: z.string() })).min(1),
  immediateActions: z.array(z.string()).min(1),
  cautions: z.array(z.string()),
});

function fallbackAnalysis(input: AnalyzeRequest, competitors: NormalizedCompetitor[]): Analysis {
  const allReviews = competitors.flatMap((item) => item.reviews ?? []);
  const priceHints = competitors.flatMap((item) => item.priceHints ?? []);
  const wageHints = competitors.flatMap((item) => item.wageHints?.map((hint) => hint.amountText) ?? []);
  const rated = competitors.map((item) => item.rating).filter((rating): rating is number => typeof rating === "number");
  const average = rated.length ? (rated.reduce((sum, rating) => sum + rating, 0) / rated.length).toFixed(1) : "未取得";
  const moneyHints = Array.from(new Set(wageHints.length > 0 ? wageHints : priceHints)).slice(0, 10);

  return {
    summary: `${input.region}の${input.industry}について、Apifyで取得したGoogle Mapsデータをもとに比較しました。平均評価は${average}で、口コミ訴求と公式サイト導線の整備が初期改善ポイントです。`,
    competitorsOverview: `${competitors.length}件の競合候補を取得しました。評価、口コミ件数、公式サイトURL、営業時間情報を中心に比較できます。`,
    priceAndWageEstimate: moneyHints.length > 0 ? `検出候補: ${moneyHints.join(" / ")}` : "Google Mapsと求人検索結果内では価格・時給の明確な記載は未検出です。",
    positiveReviewTrends: allReviews.length > 0 ? ["丁寧な対応、説明のわかりやすさ、立地や予約しやすさが評価されやすい可能性があります。"] : ["口コミ本文が少ないため、傾向は追加取得後に精査してください。"],
    negativeReviewTrends: ["待ち時間、料金の不透明さ、スタッフ対応のばらつきは悪い口コミになりやすい観点です。"],
    gapFromOwnCompany: [
      `${input.companyName}のGoogle Maps表示、口コミ件数、公式サイト導線を競合一覧と並べて確認してください。`,
      "競合の強みが口コミ上で明確な場合、自社ページでも同じ比較軸を先回りして説明する必要があります。",
    ],
    priorities: [
      {
        title: "Google Maps上の信頼材料を増やす",
        reason: "評価点と口コミ件数が比較の入口になっており、競合との差が見えやすい領域です。",
        impact: "検索結果からのクリック率と問い合わせ率の改善",
      },
      {
        title: "価格・時給の不安を減らす",
        reason: moneyHints.length > 0 ? "一部競合では価格・給与らしき情報が確認でき、比較検討の材料になっています。" : "価格や時給が検索結果だけでは見えづらく、公式サイト側で補完する余地があります。",
        impact: "検討離脱の低下",
      },
      {
        title: "良い口コミの言葉をWebと求人に反映する",
        reason: "実際の口コミ表現は、顧客や応募者が評価する具体的な強みを示します。",
        impact: "訴求の説得力向上",
      },
    ],
    immediateActions: [
      "競合上位5件の口コミを、対応・価格・待ち時間・アクセスの4分類に整理する",
      "Googleビジネスプロフィールに営業時間、公式サイトURL、写真、よくある質問を最新化する",
      "公式サイト上部に料金目安または求人条件の要点を追加する",
    ],
    cautions: ["時給情報はApifyのGoogle検索結果から抽出した候補です。求人ページ本文の詳細確認は次フェーズで強化してください。"],
  };
}

async function saveToSupabase(
  input: AnalyzeRequest,
  competitors: NormalizedCompetitor[],
  analysis: Analysis,
): Promise<{ id: string } | null> {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!supabaseUrl || !serviceRoleKey) return null;

  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false },
  });

  const { data, error } = await supabase
    .from("competitor_analyses")
    .insert({
      company_name: input.companyName,
      region: input.region,
      industry: input.industry,
      research_goal: input.researchGoal,
      competitors,
      recommendation: analysis,
      raw_sources: {
        source: "apify",
        actors: [APIFY_GOOGLE_MAPS_ACTOR, APIFY_GOOGLE_SEARCH_ACTOR, APIFY_WEBSITE_CONTENT_CRAWLER_ACTOR],
        cacheVersion: CACHE_VERSION,
        cacheKey: buildSearchCacheKey(input),
        normalizedInput: normalizeSearchInput(input),
      },
    })
    .select("id")
    .single();

  if (error) {
    console.error("Supabase save failed", error);
    return null;
  }

  return data;
}

async function findCachedAnalysis(input: AnalyzeRequest): Promise<CachedAnalysis | null> {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!supabaseUrl || !serviceRoleKey) return null;

  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false },
  });
  const cacheKey = buildSearchCacheKey(input);

  const { data: keyedData, error: keyedError } = await supabase
    .from("competitor_analyses")
    .select("id, competitors, recommendation, raw_sources")
    .eq("raw_sources->>cacheKey", cacheKey)
    .eq("raw_sources->>cacheVersion", CACHE_VERSION)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (keyedError) {
    console.error("Supabase cache key lookup failed", keyedError);
  }

  const keyedCache = parseCachedAnalysisRow(keyedData);
  if (keyedCache) return keyedCache;

  const { data, error } = await supabase
    .from("competitor_analyses")
    .select("id, company_name, region, industry, research_goal, competitors, recommendation, raw_sources")
    .eq("research_goal", input.researchGoal)
    .order("created_at", { ascending: false })
    .limit(100);

  if (error) {
    console.error("Supabase normalized cache lookup failed", error);
    return null;
  }

  const normalizedInput = normalizeSearchInput(input);
  const matched = data?.find((row) => {
    if (!isCompatibleCacheRow(row)) return false;

    const normalizedRow = normalizeSearchInput({
      companyName: row.company_name,
      region: row.region,
      industry: row.industry,
      researchGoal: row.research_goal,
    });

    return (
      normalizedRow.companyName === normalizedInput.companyName &&
      normalizedRow.region === normalizedInput.region &&
      normalizedRow.industry === normalizedInput.industry &&
      normalizedRow.researchGoal === normalizedInput.researchGoal
    );
  });

  return parseCachedAnalysisRow(matched);
}

function isCompatibleCacheRow(row: unknown): boolean {
  if (!isRecord(row) || !isRecord(row.raw_sources)) return false;
  return row.raw_sources.cacheVersion === CACHE_VERSION;
}

function parseCachedAnalysisRow(row: unknown): CachedAnalysis | null {
  if (!isRecord(row)) return null;

  const competitors = z.array(normalizedCompetitorSchema).safeParse(row.competitors);
  const analysis = analysisSchema.safeParse(row.recommendation);

  if (!competitors.success || !analysis.success || typeof row.id !== "string") {
    console.warn("Supabase cache found, but stored shape is incompatible", row.id);
    return null;
  }

  return {
    id: row.id,
    competitors: competitors.data,
    analysis: analysis.data,
  };
}

const normalizedCompetitorSchema = z.object({
  name: z.string(),
  address: z.string().optional(),
  websiteUrl: z.string().optional(),
  mapsUrl: z.string().optional(),
  rating: z.number().optional(),
  reviewCount: z.number().optional(),
  reviews: z.array(z.string()).optional(),
  businessInfo: z.string().optional(),
  priceHints: z.array(z.string()).optional(),
  wageHints: z
    .array(
      z.object({
        amountText: z.string(),
        sourceTitle: z.string().optional(),
        sourceUrl: z.string().optional(),
        sourceType: z.enum(["official_site", "job_board", "unknown"]),
      }),
    )
    .optional(),
  recruitmentExtracts: z
    .array(
      z.object({
        company_name: z.string().nullable(),
        job_title: z.string().nullable(),
        employment_type: z.string().nullable(),
        hourly_wage: z.string().nullable(),
        monthly_salary: z.string().nullable(),
        annual_salary: z.string().nullable(),
        benefits: z.string().nullable(),
        working_hours: z.string().nullable(),
        holidays: z.string().nullable(),
        source_url: z.string(),
        extracted_text_summary: z.string().nullable(),
      }),
    )
    .optional(),
  source: z.literal("apify"),
});

function buildSearchCacheKey(input: AnalyzeRequest): string {
  const normalized = normalizeSearchInput(input);
  return [CACHE_VERSION, normalized.companyName, normalized.region, normalized.industry, normalized.researchGoal].join("|");
}

function normalizeSearchInput(input: AnalyzeRequest): AnalyzeRequest {
  return {
    companyName: normalizeCacheText(input.companyName, "company"),
    region: normalizeCacheText(input.region, "region"),
    industry: normalizeCacheText(input.industry, "industry"),
    researchGoal: input.researchGoal,
  };
}

function normalizeCacheText(value: string, field: "company" | "region" | "industry"): string {
  let normalized = value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[‐‑‒–—−ー]/g, "-")
    .replace(/[\s"'`.,，。、・/／\\|｜()（）【】\[\]{}｛｝「」『』<>＜＞:：;；_-]+/g, "");

  if (field === "company") {
    normalized = normalized.replace(/^(株式会社|有限会社|合同会社|医療法人社団|医療法人|社会福祉法人|一般社団法人|公益社団法人)/g, "");
    normalized = normalized.replace(/(株式会社|有限会社|合同会社|医療法人社団|医療法人|社会福祉法人|一般社団法人|公益社団法人)$/g, "");
  }

  if (field === "region") {
    normalized = normalized.replace(
      /東京都|北海道|大阪府|京都府|青森県|岩手県|宮城県|秋田県|山形県|福島県|茨城県|栃木県|群馬県|埼玉県|千葉県|神奈川県|新潟県|富山県|石川県|福井県|山梨県|長野県|岐阜県|静岡県|愛知県|三重県|滋賀県|兵庫県|奈良県|和歌山県|鳥取県|島根県|岡山県|広島県|山口県|徳島県|香川県|愛媛県|高知県|福岡県|佐賀県|長崎県|熊本県|大分県|宮崎県|鹿児島県|沖縄県/g,
      "",
    );
  }

  if (field === "industry") {
    normalized = normalized.replace(/クリニック/g, "医院").replace(/歯医者/g, "歯科医院");
  }

  return normalized;
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function firstNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string") {
      const parsed = Number.parseFloat(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function toSearchableText(value: unknown): string {
  if (!value) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map(toSearchableText).filter(Boolean).join(" ");
  if (isRecord(value)) return Object.values(value).map(toSearchableText).filter(Boolean).join(" ");
  return "";
}
