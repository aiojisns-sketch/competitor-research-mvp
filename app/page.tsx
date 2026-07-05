"use client";

import { FormEvent, useEffect, useMemo, useState } from "react";
import { ArrowRight, BarChart3, CheckCircle2, Download, Loader2, Search, Sparkles } from "lucide-react";

type Competitor = {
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

type AnalysisResult = {
  competitors: Competitor[];
  analysis: Analysis;
  saved: boolean;
  recordId?: string;
  mode: "apify" | "cache";
};

const initialForm = {
  companyName: "",
  region: "",
  industry: "",
  researchGoal: "競合調査",
};

const researchGoals = ["求人改善", "価格改善", "口コミ改善", "競合調査"] as const;

const loadingSteps = [
  {
    title: "競合会社リサーチ中",
    description: "地域と業種からGoogle Maps上の候補を集めています。",
  },
  {
    title: "口コミを収集中",
    description: "評価、口コミ件数、口コミ本文を整理しています。",
  },
  {
    title: "給与情報を探索中",
    description: "採用ページや求人媒体の本文から時給・月給を探しています。",
  },
  {
    title: "福利厚生を確認中",
    description: "勤務時間、休日、待遇などの採用条件を抜き出しています。",
  },
  {
    title: "改善提案を作成中",
    description: "集めた情報をもとに優先順位と次のアクションをまとめています。",
  },
];

export default function Home() {
  const [form, setForm] = useState(initialForm);
  const [result, setResult] = useState<AnalysisResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingStepIndex, setLoadingStepIndex] = useState(0);
  const [error, setError] = useState("");

  const metrics = useMemo(() => {
    const competitors = result?.competitors ?? [];
    const rated = competitors.filter((item) => typeof item.rating === "number");
    const average =
      rated.length > 0
        ? (rated.reduce((sum, item) => sum + (item.rating ?? 0), 0) / rated.length).toFixed(1)
        : "-";

    return {
      count: competitors.length,
      average,
    };
  }, [result]);

  useEffect(() => {
    if (!loading) {
      setLoadingStepIndex(0);
      return;
    }

    const timer = window.setInterval(() => {
      setLoadingStepIndex((current) => Math.min(current + 1, loadingSteps.length - 1));
    }, 9000);

    return () => window.clearInterval(timer);
  }, [loading]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setLoading(true);
    setError("");

    try {
      const response = await fetch("/api/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(form),
      });
      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error ?? "分析に失敗しました");
      }

      setResult(data);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "分析に失敗しました");
    } finally {
      setLoading(false);
    }
  }

  function downloadCompetitorsCsv() {
    if (!result) return;

    downloadCsv(
      `competitors-${safeFilePart(form.companyName)}.csv`,
      [
        ["競合候補", "住所", "公式サイトURL", "Google Maps URL", "評価", "口コミ件数", "営業時間/業態", "時給/給与候補", "価格ヒント", "取得元"],
        ...result.competitors.map((item) => [
          item.name,
          item.address ?? "",
          item.websiteUrl ?? "",
          item.mapsUrl ?? "",
          item.rating ?? "",
          item.reviewCount ?? "",
          item.businessInfo ?? "",
          item.wageHints?.map((hint) => hint.amountText).join(" / ") ?? "",
          item.priceHints?.join(" / ") ?? "",
          item.source,
        ]),
      ],
    );
  }

  function downloadWageCsv() {
    if (!result) return;

    downloadCsv(
      `wage-price-hints-${safeFilePart(form.companyName)}.csv`,
      [
        ["競合候補", "住所", "種別", "金額/ヒント", "福利厚生", "勤務時間", "休日", "取得元種別", "取得元タイトル", "取得元URL"],
        ...result.competitors.flatMap((item) => [
          ...(item.wageHints?.map((hint) => [
            item.name,
            item.address ?? "",
            "時給/給与",
            hint.amountText,
            "",
            "",
            "",
            hint.sourceType,
            hint.sourceTitle ?? "",
            hint.sourceUrl ?? "",
          ]) ?? []),
          ...(item.recruitmentExtracts?.map((extract) => [
            item.name,
            item.address ?? "",
            "採用ページ抽出",
            [extract.hourly_wage, extract.monthly_salary, extract.annual_salary].filter(Boolean).join(" / "),
            extract.benefits ?? "",
            extract.working_hours ?? "",
            extract.holidays ?? "",
            classifyRecruitmentSource(extract.source_url),
            extract.job_title ?? "",
            extract.source_url,
          ]) ?? []),
          ...(item.priceHints?.map((hint) => [item.name, item.address ?? "", "価格ヒント", hint, "", "", "", "", "", ""]) ?? []),
        ]),
      ],
    );
  }

  function downloadReviewsCsv() {
    if (!result) return;

    downloadCsv(
      `reviews-${safeFilePart(form.companyName)}.csv`,
      [
        ["競合候補", "住所", "評価", "口コミ件数", "口コミ番号", "口コミ本文"],
        ...result.competitors.flatMap((item) =>
          item.reviews?.length
            ? item.reviews.map((review, index) => [item.name, item.address ?? "", item.rating ?? "", item.reviewCount ?? "", index + 1, review])
            : [[item.name, item.address ?? "", item.rating ?? "", item.reviewCount ?? "", "", ""]],
        ),
      ],
    );
  }

  return (
    <main className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-mark">
            <BarChart3 size={22} aria-hidden="true" />
          </div>
          <span>競合改善リサーチ</span>
        </div>

        <div className="intro">
          <h1>競合の求人・価格・口コミから、次の打ち手を整理する。</h1>
          <p>
            会社名と地域、業種を入れるだけで候補を集め、表に整え、改善優先順位と今日から動ける3つの施策を返します。
          </p>
        </div>

        <form className="form" onSubmit={handleSubmit}>
          <div className="field">
            <label htmlFor="companyName">会社名</label>
            <input
              id="companyName"
              required
              value={form.companyName}
              placeholder="例: 山田歯科クリニック"
              onChange={(event) => setForm({ ...form, companyName: event.target.value })}
            />
          </div>
          <div className="field">
            <label htmlFor="region">地域</label>
            <input
              id="region"
              required
              value={form.region}
              placeholder="例: 東京都世田谷区"
              onChange={(event) => setForm({ ...form, region: event.target.value })}
            />
          </div>
          <div className="field">
            <label htmlFor="industry">業種</label>
            <input
              id="industry"
              required
              value={form.industry}
              placeholder="例: 歯科医院"
              onChange={(event) => setForm({ ...form, industry: event.target.value })}
            />
          </div>
          <div className="field">
            <label htmlFor="researchGoal">調査目的</label>
            <select
              id="researchGoal"
              required
              value={form.researchGoal}
              onChange={(event) => setForm({ ...form, researchGoal: event.target.value })}
            >
              {researchGoals.map((goal) => (
                <option key={goal} value={goal}>
                  {goal}
                </option>
              ))}
            </select>
          </div>
          <button className="primary-button" type="submit" disabled={loading}>
            {loading ? <Loader2 size={18} className="spin" aria-hidden="true" /> : <Search size={18} aria-hidden="true" />}
            {loading ? "分析中" : "競合を分析"}
          </button>
        </form>
      </aside>

      <section className="main">
        {error ? <div className="error">{error}</div> : null}

        {loading ? <LoadingProgress stepIndex={loadingStepIndex} /> : null}

        <div className="status-row">
          <div className="metric">
            <span>競合候補</span>
            <strong>{metrics.count}</strong>
          </div>
          <div className="metric">
            <span>平均評価</span>
            <strong>{metrics.average}</strong>
          </div>
        </div>

        {!result ? (
          <div className="empty">
            <div>
              <Search size={34} aria-hidden="true" />
              <p>左のフォームから分析を開始してください。</p>
            </div>
          </div>
        ) : (
          <>
            <section className="section">
              <div className="section-header">
                <h2>改善提案</h2>
                <span className="badge">
                  <CheckCircle2 size={14} aria-hidden="true" />
                  {result.mode === "cache" ? "DBキャッシュ" : "Apify連携"}
                </span>
              </div>
              <p className="reason">{result.analysis.summary}</p>
              <div className="recommendation-grid">
                <div className="column">
                  <h3 className="subhead">改善優先順位</h3>
                  <ul className="priority-list" aria-label="改善優先順位">
                    {result.analysis.priorities.map((item, index) => (
                      <li key={item.title}>
                        <div className="priority">
                          <b>{index + 1}</b>
                          <span>{item.title}</span>
                        </div>
                        <p className="reason">{item.reason}</p>
                        <p className="reason">期待効果: {item.impact}</p>
                      </li>
                    ))}
                  </ul>
                </div>
                <div className="column">
                  <h3 className="subhead">今すぐやるべき3つ</h3>
                  <ul className="action-list" aria-label="今すぐやるべき3つ">
                    {result.analysis.immediateActions.map((action) => (
                      <li key={action}>
                        <ArrowRight size={16} aria-hidden="true" /> {action}
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            </section>

            <section className="section">
              <div className="section-header">
                <h2>口コミ分析</h2>
                <span className="badge">Google Maps</span>
              </div>
              <div className="insight-grid">
                <div>
                  <h3 className="subhead">良い口コミの傾向</h3>
                  <ul className="compact-list">
                    {result.analysis.positiveReviewTrends.map((trend) => (
                      <li key={trend}>{trend}</li>
                    ))}
                  </ul>
                </div>
                <div>
                  <h3 className="subhead">悪い口コミの傾向</h3>
                  <ul className="compact-list">
                    {result.analysis.negativeReviewTrends.map((trend) => (
                      <li key={trend}>{trend}</li>
                    ))}
                  </ul>
                </div>
              </div>
              <div className="insight-grid">
                <div>
                  <h3 className="subhead">価格帯/時給帯の推定</h3>
                  <p className="reason">{result.analysis.priceAndWageEstimate}</p>
                </div>
                <div>
                  <h3 className="subhead">自社との差分</h3>
                  <ul className="compact-list">
                    {result.analysis.gapFromOwnCompany.map((gap) => (
                      <li key={gap}>{gap}</li>
                    ))}
                  </ul>
                </div>
              </div>
              <h3 className="subhead">注意点</h3>
              <ul className="compact-list">
                {result.analysis.cautions.map((caution) => (
                  <li key={caution}>{caution}</li>
                ))}
              </ul>
            </section>

            <div className="table-wrap">
              <div className="table-header">
                <h2>競合比較表</h2>
                <button className="secondary-button" type="button" onClick={downloadCompetitorsCsv}>
                  <Download size={16} aria-hidden="true" />
                  CSV
                </button>
              </div>
              <table>
                <thead>
                  <tr>
                    <th>競合候補</th>
                    <th>住所</th>
                    <th>公式サイト</th>
                    <th>Google Maps</th>
                    <th>評価</th>
                    <th>口コミ件数</th>
                    <th>営業時間/業態</th>
                    <th>時給/給与候補</th>
                    <th>取得元</th>
                  </tr>
                </thead>
                <tbody>
                  {result.competitors.map((item) => (
                    <tr key={`${item.name}-${item.address}`}>
                      <td>{item.name}</td>
                      <td>{item.address || "-"}</td>
                      <td>
                        {item.websiteUrl ? (
                          <a href={item.websiteUrl} target="_blank" rel="noreferrer">
                            表示
                          </a>
                        ) : (
                          "-"
                        )}
                      </td>
                      <td>
                        {item.mapsUrl ? (
                          <a href={item.mapsUrl} target="_blank" rel="noreferrer">
                            地図
                          </a>
                        ) : (
                          "-"
                        )}
                      </td>
                      <td>{item.rating ?? "-"}</td>
                      <td>{item.reviewCount ?? "-"}</td>
                      <td>{item.businessInfo || "-"}</td>
                      <td>
                        {item.wageHints?.length
                          ? item.wageHints.map((hint) => hint.amountText).join(" / ")
                          : "-"}
                      </td>
                      <td>{item.source}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <section className="section">
              <div className="section-header">
                <h2>時給・価格ヒント一覧</h2>
                <button className="secondary-button" type="button" onClick={downloadWageCsv}>
                  <Download size={16} aria-hidden="true" />
                  CSV
                </button>
              </div>
              <div className="source-list">
                {result.competitors.map((item) => (
                  <article className="source-item" key={`${item.name}-price`}>
                    <div>
                      <h3>{item.name}</h3>
                      <p>{item.address || "住所未取得"}</p>
                    </div>
                    {item.wageHints?.length ? (
                      <ul className="chip-list">
                        {item.wageHints.map((hint) => (
                          <li key={`${item.name}-${hint.amountText}-${hint.sourceUrl ?? ""}`}>
                            {hint.sourceUrl ? (
                              <a href={hint.sourceUrl} target="_blank" rel="noreferrer">
                                {hint.amountText}
                              </a>
                            ) : (
                              hint.amountText
                            )}
                            <span>{hint.sourceType === "job_board" ? "求人サイト" : "採用/公式"}</span>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p>時給・給与候補は未検出です</p>
                    )}
                    {item.recruitmentExtracts?.some((extract) => extract.benefits) ? (
                      <ul className="compact-list">
                        {item.recruitmentExtracts
                          .filter((extract) => extract.benefits)
                          .map((extract) => (
                            <li key={`${item.name}-${extract.source_url}-benefits`}>
                              福利厚生: {extract.benefits}
                            </li>
                          ))}
                      </ul>
                    ) : null}
                  </article>
                ))}
              </div>
            </section>

            <section className="section">
              <div className="section-header">
                <h2>口コミ収集一覧</h2>
                <button className="secondary-button" type="button" onClick={downloadReviewsCsv}>
                  <Download size={16} aria-hidden="true" />
                  CSV
                </button>
              </div>
              <div className="source-list">
                {result.competitors.map((item) => (
                  <article className="source-item" key={`${item.name}-reviews`}>
                    <div>
                      <h3>{item.name}</h3>
                      <p>
                        評価 {item.rating ?? "-"} / 口コミ件数 {item.reviewCount ?? "-"}
                      </p>
                    </div>
                    {item.reviews?.length ? (
                      <ul className="review-list">
                        {item.reviews.map((review, index) => (
                          <li key={`${item.name}-review-${index}`}>{review}</li>
                        ))}
                      </ul>
                    ) : (
                      <p>口コミ本文は未取得です</p>
                    )}
                  </article>
                ))}
              </div>
            </section>

            <section className="section">
              <div className="section-header">
                <h2>採用ページ抽出</h2>
                <span className="badge">公式/求人媒体</span>
              </div>
              <div className="source-list">
                {result.competitors.flatMap((item) =>
                  (item.recruitmentExtracts ?? []).map((extract) => (
                    <article className="source-item" key={`${item.name}-${extract.source_url}`}>
                      <div>
                        <h3>{item.name}</h3>
                        <p>
                          <a href={extract.source_url} target="_blank" rel="noreferrer">
                            採用ページ
                          </a>
                          <span className="inline-source">{classifyRecruitmentSource(extract.source_url)}</span>
                        </p>
                      </div>
                      <dl className="extract-grid">
                        <div>
                          <dt>会社名</dt>
                          <dd>{extract.company_name ?? "-"}</dd>
                        </div>
                        <div>
                          <dt>職種</dt>
                          <dd>{extract.job_title ?? "-"}</dd>
                        </div>
                        <div>
                          <dt>雇用形態</dt>
                          <dd>{extract.employment_type ?? "-"}</dd>
                        </div>
                        <div>
                          <dt>時給</dt>
                          <dd>{extract.hourly_wage ?? "-"}</dd>
                        </div>
                        <div>
                          <dt>月給</dt>
                          <dd>{extract.monthly_salary ?? "-"}</dd>
                        </div>
                        <div>
                          <dt>年収</dt>
                          <dd>{extract.annual_salary ?? "-"}</dd>
                        </div>
                        <div>
                          <dt>福利厚生</dt>
                          <dd>{extract.benefits ?? "-"}</dd>
                        </div>
                        <div>
                          <dt>勤務時間</dt>
                          <dd>{extract.working_hours ?? "-"}</dd>
                        </div>
                        <div>
                          <dt>休日</dt>
                          <dd>{extract.holidays ?? "-"}</dd>
                        </div>
                      </dl>
                      <p>{extract.extracted_text_summary ?? "抽出サマリーはありません"}</p>
                    </article>
                  )),
                )}
                {result.competitors.every((item) => !item.recruitmentExtracts?.length) ? (
                  <article className="source-item">
                    <p>採用ページの本文抽出結果はまだありません。</p>
                  </article>
                ) : null}
              </div>
            </section>

            <section className="section">
              <div className="section-header">
                <h2>取得元データ一覧</h2>
                <span className="badge">{result.competitors.length}件</span>
              </div>
              <div className="source-list">
                {result.competitors.map((item) => (
                  <article className="source-item" key={`${item.name}-source`}>
                    <div>
                      <h3>{item.name}</h3>
                      <p>{item.address || "住所未取得"}</p>
                    </div>
                    <p>{item.reviews?.length ? item.reviews.join(" / ") : "口コミ本文は未取得です"}</p>
                  </article>
                ))}
              </div>
            </section>
          </>
        )}
      </section>
    </main>
  );
}

function LoadingProgress({ stepIndex }: { stepIndex: number }) {
  const current = loadingSteps[stepIndex];

  return (
    <section className="loading-panel" aria-live="polite">
      <div className="loading-scene" aria-hidden="true">
        <div className="scanner-card">
          <span />
          <span />
          <span />
        </div>
        <div className="scan-beam" />
        <div className="spark spark-a" />
        <div className="spark spark-b" />
      </div>
      <div className="speech-bubble">
        <div className="bubble-title">
          <Sparkles size={17} aria-hidden="true" />
          {current.title}
        </div>
        <p>{current.description}</p>
        <ol className="progress-dots" aria-label="分析ステップ">
          {loadingSteps.map((step, index) => (
            <li className={index <= stepIndex ? "active" : ""} key={step.title}>
              <span>{index + 1}</span>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}

function downloadCsv(filename: string, rows: Array<Array<string | number>>) {
  const csv = rows.map((row) => row.map(csvCell).join(",")).join("\r\n");
  const blob = new Blob([`\uFEFF${csv}`], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

function csvCell(value: string | number) {
  const text = String(value ?? "");
  return `"${text.replace(/"/g, '""')}"`;
}

function safeFilePart(value: string) {
  const normalized = value.normalize("NFKC").trim().replace(/[\\/:*?"<>|\\s]+/g, "-");
  return normalized || "analysis";
}

function classifyRecruitmentSource(url: string) {
  return /indeed|求人ボックス|kyujinbox|townwork|タウンワーク|baitoru|バイトル|stanby|スタンバイ|job-medley|ジョブメドレー|hellowork|ハローワーク/i.test(url)
    ? "求人媒体"
    : "公式/採用ページ";
}
