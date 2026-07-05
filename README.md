# 競合会社リサーチ改善提案 MVP

会社名・地域・業種・調査目的からApifyのGoogle Maps Scraperで競合候補と口コミを収集し、求人・商品価格・口コミの観点で改善提案を出す試作アプリです。

## セットアップ

```bash
npm install
cp .env.example .env.local
npm run dev
```

`APIFY_TOKEN` は必須です。Apifyの `compass/crawler-google-places` ActorでGoogle Mapsの競合候補、公式サイトURL、評価、口コミ、営業時間、価格らしき情報を取得します。

時給・月給候補は、同じApify内の `apify/google-search-scraper` Actorで競合名と地域を使って求人/採用検索し、検索結果タイトルとスニペットから抽出します。

`OPENAI_API_KEY` を設定すると改善提案がAI生成されます。未設定の場合は、取得データをもとにした簡易提案を表示します。

## Supabase保存

Supabaseで以下のSQLを実行してください。

```sql
create table competitor_analyses (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  company_name text not null,
  region text not null,
  industry text not null,
  research_goal text not null,
  competitors jsonb not null,
  recommendation jsonb not null,
  raw_sources jsonb
);

create index if not exists competitor_analyses_created_at_idx
  on competitor_analyses (created_at desc);

create index if not exists competitor_analyses_cache_lookup_idx
  on competitor_analyses (company_name, region, industry, research_goal, created_at desc);
```

`.env.local` に `NEXT_PUBLIC_SUPABASE_URL` と `SUPABASE_SERVICE_ROLE_KEY` を設定すると、Apify用に正規化した競合データと分析結果が保存されます。

同じ `会社名 + 地域 + 業種 + 調査目的` で再検索した場合は、Supabaseの最新保存結果を先に返すため、Google Maps ActorもGoogle Search Actorも実行せず、Apifyクレジットを消費しません。
