# Trailhead Permits — Comprehensive Build Plan
**Agentic AI App for Multi-Jurisdictional 4x4 / Overland Route Permitting on Manus AI**
*Working title: "Trailhead Permits" (placeholder — final naming TBD by Rick)*
*Plan version: v1.0 — May 10, 2026*

---

## TL;DR

- **Build a hybrid architecture**: a thin Next.js + Supabase + PostGIS web app shell that owns persistence, payments, auth, and the map UI, paired with **Manus 1.6 agents called via the Manus API (`api.manus.ai/v1`)** doing the heavy lifting — jurisdiction detection, rules reasoning, agency-site browsing, and PDF form pre-fill. Manus is exceptional at agentic *workflows* but its session-bound credit model and consumer-tier billing (Pro $20–$200/mo, ~$0.01/credit, single complex tasks burn 500–1,000 credits) make a freemium consumer app *natively hosted in Manus* economically and architecturally untenable. Use Manus as the agentic backend; not the front door.
- **Recommend a hybrid orchestration pattern**: one **Trip Orchestrator** (a Manus *Project* with persistent instructions and a roster of **Manus Skills**) that delegates to seven worker agents for MVP — Trip Intake, Route Geocoding, Jurisdiction Detection, Rules Engine, Permit Research (browser-using), Application Generator, and Deadline Tracker. Phase 2 adds Closure-Watch, Insurance Broker, Document Vault, and Notification agents. Encode permit rules as a **hybrid system**: a versioned JSON rule registry (deterministic, queryable) + an LLM-based "rules interpreter" Skill that handles edge cases and natural-language exceptions.
- **Telluride→Moab is the perfect flagship**. A 12-vehicle / 24-person non-commercial club run in late July crosses ~7 distinct jurisdictional layers (USFS GMUG-Norwood RD, USFS GMUG-Ouray RD, USFS Manti-La Sal, BLM Uncompahgre FO, BLM Moab FO, San Miguel/Montrose/Grand-CO/Grand-UT counties, plus Colorado & Utah state OHV regimes). The flow trips zero hard SRP triggers (under 25 vehicles, non-commercial, non-competitive) but generates a **17-line permit-and-prep matrix** including 12× CO OHV permits, 12× UT non-resident OHV permits + 24× Utah OHV Education Course completions, county sheriff courtesy notifications, and optional BLM Moab FO organized-group consult — exactly the kind of complexity that justifies the paid tier. **Recommended pricing: $0 Free / $49 per-trip / $349 annual unlimited Pro / $899 annual Outfitter/Guide tier.**

---

## 1. AGENTIC ARCHITECTURE — Recommended Multi-Agent Design

### 1.1 What Manus Actually Is (and Isn't), as of May 2026

Manus (Butterfly Effect / Monica.im, HQ Singapore; Meta announced a ~$2B acquisition in Dec 2025, which China's MOFCOM blocked on April 27, 2026 — the product continues operating normally) is a **general-purpose autonomous agent platform**. The technically-relevant facts for this build:

| Manus capability | Reality | Implication for Rick |
|---|---|---|
| Sandboxed Ubuntu VM per session | ✅ Full shell, browser, code exec, file system | Can run our jurisdiction-overlay GIS code, browse RAPTOR, fill PDFs |
| **Cloud Computer** (launched Apr 30, 2026) | Persistent always-on Ubuntu instance per user | Use for closure-watch / scheduled jobs |
| **Manus API v2** at `api.manus.ai/v1` | REST: `/tasks`, `/projects`, `/files`, `/webhooks`, `/skills` | This is how our app shell drives Manus |
| `task_mode` & `agent_profile` | `chat | adaptive | agent`; `manus-1.6-Lite | 1.6 | 1.6-Max` (50% Lite discount) | Use Lite for cheap intake, 1.6 for jurisdiction logic, Max for final plan |
| **Skills** (Anthropic Agent Skills open standard, Markdown + scripts) | Reusable file-system playbooks invoked via `/skill-name` | This is where our permit rules + agency SOPs live |
| **Connectors** | Pre-built (Gmail, Notion, Calendar, Slack) + Custom REST API connector with secrets vault | We register connectors for RIDB, BLM SMA ArcGIS, USFS MVUM, K&K, Stripe |
| **Multi-agent orchestration** | "Wide Research" spawns parallel general-purpose subagents; Manus does **not** ship a native named-role supervisor framework | We architect supervisor + workers ourselves via Skills + Projects |
| Web app builder | Generates full-stack apps (frontend, DB, auth, Stripe sandbox), but apps are tied to Manus hosting unless exported via GitHub | Use only for prototypes; production UI lives outside Manus |
| Pricing (May 2026 official) | Free: 300 daily refresh + 1,000 starter credits, 1 concurrent task; Pro $20/$40/$200 = 4k/8k/40k monthly credits; Team $20+/seat (2-min); ~$0.01/credit; complex tasks 500–1,000+ credits | Freemium to end-users **must not** burn Manus credits 1:1 — we batch & cache aggressively |
| Files API | 48-hour auto-delete unless persisted | We mirror everything to our own S3-equivalent |

**Verdict:** Manus is the right *agentic engine* but the *wrong frontend*. Rick should treat Manus the way teams treat OpenAI Assistants or Claude Agents — a powerful but session-bound backend you call, not host on.

### 1.2 Recommended Pattern: Hybrid Orchestrator + Specialized Workers

A single monolithic Manus task per trip is technically possible but burns credits unpredictably (one user-described "deep research" task burns 500–900 credits) and concentrates failure risk. A pure multi-agent supervisor (e.g., CrewAI-style named roles) is foreign to Manus. The recommended pattern is:

```
┌───────────────────────────────────────────────────────────┐
│  Next.js + Supabase web app (UI, Auth, Billing, Vault)   │
│                  ▼                          ▲             │
│   POST /v1/tasks                  webhook task_stopped    │
│                  ▼                          ▲             │
│         ┌──────────────────────────────────────┐          │
│         │   TRIP ORCHESTRATOR (Manus Project)  │          │
│         │   — persistent instructions          │          │
│         │   — Skills: /jurisdiction /rules /…  │          │
│         │   — Connectors: RIDB, BLM, USFS, K&K │          │
│         └──────────────────────────────────────┘          │
│              │              │              │              │
│      ┌───────┴──────┐ ┌────┴────────┐ ┌──┴──────────┐    │
│      │ Worker tasks │ │ Worker tasks│ │ Worker tasks│    │
│      │ (1.6-Lite)   │ │ (1.6)       │ │ (1.6-Max)   │    │
│      └──────────────┘ └─────────────┘ └─────────────┘    │
└───────────────────────────────────────────────────────────┘
```

The **Trip Orchestrator** is implemented as a single **Manus Project** (Manus's first-class concept for task families with shared instructions) that owns the trip's identity. Each user trip = one Manus Project. The Orchestrator dispatches typed sub-tasks to worker agents — implemented as **Skills** invoked via slash commands inside that Project's tasks, so context windows stay tight via Progressive Disclosure (~100 tokens at startup, <5k when triggered).

### 1.3 Agent Roster

| # | Agent | Phase | Manus implementation | Inputs | Outputs | Tools/APIs |
|---|---|---|---|---|---|---|
| 1 | **Trip Intake** | MVP | Skill `/intake` on `manus-1.6-Lite`, `task_mode: adaptive` | User free-text + structured form | Validated trip JSON (origin, dest, vehicles[], dates, commercial bool, group size) | None — pure conversation |
| 2 | **Route Geocoding** | MVP | Skill `/geocode-route` on `1.6` | Trip JSON + user-provided GPX or POI list | Ordered GPX with timestamps; bounding box | Mapbox Directions API (off-road profile via `mapbox/driving`), CalTopo route import, optional Trails Offroad API once partnership signed |
| 3 | **Jurisdiction Detection** | MVP | Skill `/detect-jurisdictions` on `1.6`; calls our internal PostGIS service | GPX | Ordered list of jurisdictional segments with miles, agency code, sub-unit (FO/RD), special designations (Wilderness, WSA, ACEC) | Internal PostGIS `ST_Intersects` over PAD-US 4.1, BLM SMA, USFS MVUM, BIA AIAN-LAR, county GIS |
| 4 | **Rules Engine** | MVP | Skill `/apply-rules` on `1.6`; reads versioned JSON rule registry + LLM fallback | Segments + trip profile | Permit-requirement matrix (rows: agency × permit type × trigger reason × deadline × est. cost) | Internal rules.v2026Q2.json + Pinecone vector store of policy excerpts |
| 5 | **Permit Research** | MVP | Skill `/verify-current` on `1.6` with **browser tool** | Permit matrix | Verified matrix with current fees/deadlines/contacts; flags rule-registry drift | Headless browser to BLM RAPTOR (`permits.blm.gov/raptor`), USFS forest pages, state OHV portals, RIDB API |
| 6 | **Application Generator** | MVP | Skill `/generate-apps` on `1.6-Max` | Verified matrix + roster + COI | Pre-filled PDFs (FS-2700-3b/3c, BLM 2930-1 fields, state OHV checkout deep-links) | `pdf-lib` in sandbox, agency form templates stored as Skill resources |
| 7 | **Deadline Tracker** | MVP | Cron-style skill on Cloud Computer | Permit matrix + trip date | ICS calendar feed + push events at T-365/180/120/60/30/14/7/1 | Internal Postgres + Twilio/Resend |
| 8 | **Closure-Watch** | Phase 2 | Persistent Cloud Computer process polling every 6 hrs | Trip GPX bbox | Diff alerts on closures intersecting route | InciWeb scraper (`inciweb.wildfire.gov`), NIFC fire-restrictions feed, county sheriff Facebook scraper, NOAA NDFD |
| 9 | **Insurance Broker** | Phase 3 | Skill `/coi-quote` with browser tool | Roster + jurisdictions + dates | Quote requests submitted to K&K / RPS / Outdoor Insurance Group; COI PDFs returned | Browser automation; **must operate through licensed P&C broker partner — see §11** |
| 10 | **Document Vault** | Phase 2 | Not a Manus agent — pure Supabase Storage + signed URLs | COIs, waivers, MVUM screenshots, rosters | Shareable revocable links | S3-compatible storage; KMS-encrypted at rest |
| 11 | **Notification** | MVP | Internal service, not Manus | Events from Tracker / Closure-Watch | Email (Resend), SMS (Twilio), in-app push, optional auto-email to county sheriff | Resend, Twilio |

**Handoff protocol:** All inter-agent handoffs flow through the Trip Orchestrator's Project context, which persists trip state in our Supabase row (single source of truth). Agents *never* directly call each other; they return structured JSON to the Orchestrator, which passes the next sub-task to the next worker. This avoids Manus's lack of true peer-to-peer agent messaging and keeps every state transition replayable.

### 1.4 Sample System-Prompt Outline — Jurisdiction Detection Agent

```markdown
# SKILL.md — detect-jurisdictions
description: Identifies all federal, state, county, and tribal jurisdictions
             intersected by a 4x4/overland GPX route in the 8 Western US states.
trigger: /detect-jurisdictions
inputs: gpx_file_id, trip_date_range
outputs: ordered_segments[]: { miles, agency, sub_unit, special_designation,
                               raptor_office_code, contact_email,
                               tribal_lockout: bool, wilderness: bool }

## Procedure
1. Read GPX from file_id. Compute bounding box and densify line at 50m intervals.
2. POST line geometry to internal endpoint `/gis/intersect` which runs:
   - PAD-US 4.1 Combined feature class (USGS, doi.org/10.5066/P96WBCHS)
   - BLM National SMA (gis.blm.gov/arcgis/rest/services/lands/BLM_Natl_SMA_*)
   - USFS Road_MVUM + Trail_MVUM (data-usfs.hub.arcgis.com)
   - BIA AIAN National LAR (biamaps.geoplatform.gov)
   - State OHV trail layers (CO COTREX, UT AGRC, CA OHMVR …)
   - County parcel/road layers
3. Order intersections by route-distance.
4. **HARD STOP**: If any segment intersects a tribal LAR polygon AND that tribe
   has not pre-authorized motorized recreation, set `tribal_lockout: true` and
   return immediately with a re-route prompt for the user. Do not produce a
   permit list that includes tribal land traversal.
5. For each federal segment, look up the responsible field office / ranger
   district from our `agency_units` table (joins SMA polygon → FO contact).
6. Return JSON; do not interpret rules — that is the Rules Engine's job.

## Guardrails
- Never claim jurisdiction certainty under <50m offset — flag for human review.
- Never substitute agency contact info from training data; always read live row.
```

### 1.5 MVP / Phase 2 / Phase 3 Cut

| Agent | MVP (wks 3–8) | Phase 2 (9–16) | Phase 3 (17–24) |
|---|---|---|---|
| Trip Intake | ✅ | | |
| Route Geocoding | ✅ | | |
| Jurisdiction Detection | ✅ Telluride-Moab corridor only | ✅ All 8 states | |
| Rules Engine | ✅ ~120 rules covering corridor | ✅ ~600 rules across 8 states | ✅ Quarterly auto-update pipeline |
| Permit Research | ✅ | ✅ | |
| Application Generator | ✅ FS-2700-3b/3c + state OHV | ✅ BLM 2930 series + NPS day-use | ✅ All forms |
| Deadline Tracker | ✅ | | |
| Closure-Watch | | ✅ | |
| Insurance Broker | | | ✅ |
| Document Vault | basic | ✅ versioning + sharing | |
| Notification | email only | ✅ + SMS + sheriff email | ✅ + push |

---

## 2. DATA LAYER ARCHITECTURE

### 2.1 Datasets, Cadence, and Storage

| Dataset | Source | Format | Update cadence | Storage | Access pattern |
|---|---|---|---|---|---|
| **PAD-US 4.1** | USGS GAP, `doi.org/10.5066/P96WBCHS` | GDB / Shapefile / KMZ | Annual (last release Sep 2024 → 4.1; Apr 2024 → 4.0) | PostGIS table `padus` | Spatial index (GIST), joined for designation type |
| **BLM National SMA** | `gis.blm.gov/arcgis/rest/services/lands/BLM_Natl_SMA_*` | ArcGIS REST FeatureServer | Continuous (per state office) | PostGIS `blm_sma` (cached weekly via ETL) | ST_Intersects |
| **USFS Road_MVUM + Trail_MVUM** | `data-usfs.hub.arcgis.com` (USFS EDW) | FeatureServer + shapefile | Annual per forest | PostGIS `usfs_mvum_road`, `usfs_mvum_trail` | Joined to forest/RD lookup |
| **USFS Wilderness / IRA** | USFS EDW | FeatureServer | Annual | PostGIS `usfs_wilderness` | Hard-stop overlay |
| **NPS boundaries** | NPS IRMA / DOI | Shapefile | Quarterly | PostGIS `nps_units` | Used to trigger NPS-specific rules |
| **BIA AIAN-LAR** | `biamaps.geoplatform.gov/server/rest/services/DivLTR/BIA_AIAN_National_LAR` | MapServer | Continuous | PostGIS `tribal_lar` | **Hard lockout layer** |
| **CO COTREX** | Colorado state | API + shapefile | Monthly | PostGIS `co_trails` | OHV designation flags |
| **UT AGRC / SGID** | Utah state | API | Weekly | PostGIS `ut_*` | OHV trail registry |
| **CA OHMVR** | CA State Parks | Shapefile | Annual | PostGIS `ca_ohv` | SVRA boundaries |
| **NV / AZ (AZGFD) / WY State Parks / MT FWP / ID Parks & Rec** | per-agency | Mixed | Annual | PostGIS `state_ohv_*` | OHV designation |
| **County GIS** (San Miguel, Montrose, Grand-CO, Grand-UT, San Juan-UT, etc.) | County open-data portals | Mixed | Quarterly | PostGIS `counties_*` | County roads, OHV ordinances |
| **RIDB** | `ridb.recreation.gov/api/v1` (50 req/min, API key required) | REST/JSON | Live | Cache 24h in Redis | Permit/facility lookup |
| **InciWeb** | `inciweb.wildfire.gov` (no formal API) | Scraping + RSS | Hourly during fire season | Postgres `closures` | Bbox filter |
| **NIFC fire restrictions** | `data-nifc.opendata.arcgis.com` | FeatureServer | Daily | PostGIS `nifc_restrictions` | |
| **NOAA NDFD weather + soil moisture** | NOAA APIs | REST | 6-hourly | Cache 6h | Trip-day forecasting |
| **Recreation.gov reservations** | Recreation.gov (no public reservation API; readonly via RIDB) | RIDB only | Live | Cache 1h | Read-only availability |

### 2.2 Storage Architecture

- **Primary OLTP/spatial DB**: Supabase Postgres + PostGIS extension. Hosts all spatial layers, trip records, permit matrices, deadline state.
- **Vector store**: Pinecone (or Supabase pgvector) for `policy_excerpts` — chunked agency policy/handbook PDFs, FSH 2709.11 chapters, BLM SRP handbooks, county ordinances. Used by the Rules Engine's LLM fallback.
- **Object storage**: Supabase Storage (S3-compatible) for COIs, waivers, signed PDFs, MVUM screenshots, GPX archives. KMS-encrypted; row-level policies enforce per-trip access.
- **Cache**: Redis for RIDB responses, geocoding, weather.
- **Manus access pattern**: Manus agents access this stack via a **single Custom Connector** registered in the Manus workspace pointing at `https://api.trailheadpermits.com/agent/v1` with a service-account API key stored in Manus's secrets vault. We do **not** give Manus direct DB credentials. All spatial ops happen server-side via this gateway; Manus only sees JSON.

This design uses Manus as a *consumer* of our data, not a custodian — which sidesteps Manus's 48-hour file expiry and keeps PII under our control.

---

## 3. RULES ENGINE DESIGN

### 3.1 Recommendation: Hybrid (Deterministic Registry + LLM Interpreter)

Pure rule-based systems (Drools, JSON Rules Engine) can't handle the ambiguity of "is this a 'commercial' use" or "does this club run constitute 'organized'." Pure LLM-based reasoning hallucinates fees and deadlines and is non-auditable. **Hybrid is the only defensible answer.**

- **Layer A — Deterministic JSON registry** (`rules.v2026Q2.json`): every rule is encoded as `{id, jurisdiction, trigger, requirement, deadline_offset_days, fee, source_url, last_verified}`. The Rules Engine first runs this against the trip profile to produce a *candidate* requirement list with full citations.
- **Layer B — LLM Interpreter Skill** (`/interpret-edge-case`): receives the candidate list plus any "unsure" flags from Layer A and the indexed policy excerpts from the vector store. It explains, narrows, or adds requirements with strict instructions to refuse to invent fees or deadlines (must cite source URL or escalate).
- **Layer C — Permit Research Agent** then *verifies* the live agency page (RAPTOR, USFS forest site, state OHV portal) and updates `last_verified` timestamps. If a fee differs from the registry, the agent files a `rule_drift` ticket for the human ops team.

### 3.2 Sample Rule Encodings

```json
{
  "id": "BLM-MOAB-FO-ORG-GROUP-V2",
  "jurisdiction": "BLM Moab Field Office (UT-Y010)",
  "title_iii_category": "Organized Group Activity / Event",
  "trigger": {
    "all": [
      { "agency": "BLM" },
      { "field_office": "MOAB" },
      { "any_of": [
        { "vehicle_count_gte": 25 },
        { "commercial": true },
        { "competitive": true },
        { "fee_charged_to_participants": true }
      ]}
    ]
  },
  "requirement": "BLM Special Recreation Permit (SRP)",
  "form": "Submit via RAPTOR (permits.blm.gov/raptor)",
  "deadline_offset_days": 180,
  "min_fee_usd": 130,
  "post_use_report_required": true,
  "coi_required": true,
  "coi_min_general_liability_usd": 1000000,
  "additional_insured": "United States Department of the Interior - Bureau of Land Management",
  "source_url": "https://www.blm.gov/programs/recreation/permits-and-passes/special-recreation-permits/utah",
  "explore_act_title_iii": true,
  "last_verified": "2026-04-21"
}
```

```json
{
  "id": "USFS-NONCOMM-GROUP-75",
  "jurisdiction": "Any National Forest System unit",
  "trigger": {
    "all": [
      { "agency": "USFS" },
      { "participants_plus_spectators_gte": 75 },
      { "fee_charged_to_participants": false },
      { "primary_purpose_sale_of_goods_services": false }
    ]
  },
  "requirement": "Noncommercial Group Use Permit",
  "form": "FS-2700-3b",
  "regulation": "36 CFR 251.51, 36 CFR 251.54(g)",
  "fee": 0,
  "bonding_required": false,
  "insurance_required_by_reg": false,
  "deadline_offset_days": 60,
  "source_url": "https://www.fs.usda.gov/working-with-us/contracts-commercial-permits/special-use-permit-application",
  "last_verified": "2026-04-22"
}
```

```json
{
  "id": "NPS-CANY-WHITE-RIM-DAY",
  "jurisdiction": "Canyonlands NP — Island in the Sky",
  "trigger": { "route_intersects": "WHITE_RIM_ROAD" },
  "requirement": "Day-Use Backcountry Permit (per vehicle)",
  "form": "Recreation.gov self-issued",
  "max_vehicles_traveling_together": 3,
  "separation_required_for_larger": "30 minutes or 0.5 miles",
  "daily_quota": 50,
  "advance_window_hours": 24,
  "fee": 0,
  "source_url": "https://www.recreation.gov/permits/4251904",
  "last_verified": "2026-04-22"
}
```

```json
{
  "id": "UT-OHV-NONRES-2026",
  "jurisdiction": "State of Utah",
  "trigger": {
    "all": [
      { "vehicle_class_in": ["Type1_ATV","Type2_UTV","Type3_FullSize_NonStreetLegal","OffHwyMotorcycle"] },
      { "rider_residency": "non_UT" },
      { "operates_on_public_land": true }
    ]
  },
  "requirements": [
    { "item": "UT Non-Resident OHV Permit", "fee_usd": 30, "renewal": "12_months_from_purchase" },
    { "item": "Utah OHV Education Course", "fee_usd": 0, "minutes_avg": 25, "applies_to": "all_operators_18_plus" },
    { "item": "Youth OHV Education Course", "fee_usd": 35, "applies_to": "operators_under_18" }
  ],
  "exemptions": ["snowmobiles","ranching/farming","sanctioned_competitions","street_legal_full_size_jeeps"],
  "source_url": "https://recreation.utah.gov/off-highway-vehicles/ohv-registration-and-permits/non-resident-ohv-permits/",
  "last_verified": "2026-04-22"
}
```

```json
{
  "id": "CO-OHV-PERMIT-ALPINE-LOOP",
  "jurisdiction": "CO Alpine Loop counties (San Miguel/Ouray/San Juan/Hinsdale)",
  "trigger": {
    "all": [
      { "vehicle_plated_street_legal": true },
      { "operates_on": "designated_OHV_trail_or_open_area_on_public_lands" }
    ]
  },
  "requirement": "Colorado OHV Permit (sticker or carry green permit)",
  "fee_usd": 25.25,
  "validity": "Apr 1 – Mar 31",
  "additional_county_rules": {
    "valid_drivers_license_required": true,
    "ohv_liability_insurance_required": true,
    "applies_to_counties": ["San Miguel","Ouray","San Juan","Hinsdale"]
  },
  "source_url": "https://cpw.state.co.us/register-off-highway-vehicle",
  "last_verified": "2026-04-22"
}
```

```json
{
  "id": "TRIBAL-HARD-LOCKOUT",
  "jurisdiction": "Any BIA AIAN-LAR polygon",
  "trigger": { "route_intersects_tribal_land": true },
  "requirement": "HARD STOP — sovereign nation. Re-route or contact tribe directly.",
  "ui_treatment": "red_full_screen_block",
  "no_form_offered": true,
  "source_url": "https://www.bia.gov/bia/ots/dris/bogs",
  "last_verified": "2026-04-22"
}
```

```json
{
  "id": "CA-AB-232-NONRES-PERMIT",
  "jurisdiction": "State of California",
  "trigger": {
    "all": [
      { "rider_residency_in": ["AZ","CO","ID","MT","TX","UT","WY"] },
      { "vehicle_ohv_only": true },
      { "operates_on_ca_public_lands": true }
    ]
  },
  "requirement": "California Nonresident OHV Use Permit",
  "fee_usd": 30,
  "validity": "calendar_year",
  "rationale": "AB 232 (2021): CA reciprocity revoked for states that don't reciprocate to CA Green/Red Sticker.",
  "source_url": "https://ohv.parks.ca.gov/?page_id=25669",
  "last_verified": "2026-04-22"
}
```

### 3.3 Conflict Resolution

Three classes of conflict, three handlers:

1. **Stricter-wins** (default): If two rules target the same trip+segment with different requirements, the stricter requirement applies. Encoded as `precedence: "stricter_wins"` on each rule pair.
2. **Reciprocity flips** (CA AB 232 family): Modeled as a separate `reciprocity_table` keyed by `(home_state, host_state)` → `requires_nonres_permit`. Updated quarterly. The Rules Engine consults this table *before* emitting the candidate list.
3. **Federal-supersedes-county**: When a county OHV ordinance conflicts with federal land managed within county, federal rules apply on federal land; county rules apply on county roads. Each `co_county` rule has `applies_only_to_jurisdiction: ["county_road","county_land"]`.

### 3.4 Quarterly Update Pipeline

- Rules registry is **versioned** (`v2026Q1`, `v2026Q2`, …) and stored in Git. Each trip permanently pins the registry version it was scored against; re-scoring requires explicit user action ("Refresh against v2026Q3 — 3 changes affect your trip").
- A scheduled Manus Cloud Computer job (`refresh-rules`) runs nightly: it spawns Permit Research sub-tasks for every rule whose `last_verified` is >30 days old, opens a PR-style "rules drift" ticket if it detects fee/deadline changes, and notifies the human ops team via Slack. Human-in-the-loop is **mandatory** for registry merges.

---

## 4. UI/UX FOR FREEMIUM TIER

Since Manus's hosted apps are session-bound and tied to its credit billing, the production UI is built outside Manus on **Next.js (App Router) + Tailwind + shadcn/ui + Mapbox GL JS, deployed on Vercel, with Supabase for auth+DB+storage**. This is the same stack Manus itself recommends when users export their generated apps via GitHub.

### 4.1 Conversational Entry — Exact Question Order

Designed to match the structure the Trip Intake Agent expects, but presented progressively in the UI (not as a wall of form fields):

1. *"Where are you starting and where are you finishing?"* (free-text, geocoded live)
2. *"When?"* (date range picker; we show Wilderness/closure season hints inline)
3. *"How many vehicles, how many people total?"* (number steppers; 25-vehicle threshold quietly shifts UI affordances when crossed)
4. *"Are participants paying you anything? (entry fee, donation toward fuel, anything)"* (yes/no/unsure → drives commercial classification)
5. *"Is this a competitive event — are people racing or scoring?"* (yes/no)
6. *"Do you already have a route in mind, or want suggestions?"* (GPX upload, paste from onX/Gaia, or browse curated)
7. *"Vehicle types?"* (street-legal-plated / non-plated OHV / mixed — drives state OHV rules)
8. *"Where do participants live?"* (state list; drives non-resident permits & AB 232 logic)
9. *"Any minors driving?"* (drives UT Youth course)

### 4.2 Map Visualization

**Mapbox GL JS** is the recommendation. CesiumJS is overkill (no need for 3D globe), Leaflet's vector performance is weaker, and Mapbox's terrain-rgb + pre-built USFS/BLM tilesets reduce time-to-MVP by weeks. Layers: route (selected), PAD-US tinted by managing agency, USFS MVUM (toggle), BLM SMA (toggle), tribal boundaries (always-on, red-tinted), live closures (animated). Color-blind-safe palette enforced.

### 4.3 Free Tier Display — "Permit Requirement Matrix"

Shown as a sortable table after route + profile are entered. Columns: **Jurisdiction | Permit/Action Required | Why (rule citation) | Deadline | Est. Cost | Get It Yourself (link)**. Every row is fully populated and copy-paste-able. The free tier delivers genuine, complete information — the user could (with effort) act on it without paying. This is intentional: the moat isn't withholding; it's saving 8–14 hours of agency phone calls and pre-filled forms.

### 4.4 Paid Tier UI Components

- **Generate applications**: a single "Generate all 7 applications" button → produces a zip of pre-filled PDFs + state-OHV deep links
- **Deadline calendar**: integrated view; "Subscribe to ICS" button for Google/Apple Calendar; T-365/180/120/60/30/14/7/1 alerts
- **Document vault**: drag-drop COIs, waivers, vehicle insurance cards, MVUM screenshots; per-trip vault with shareable revocable link
- **Closure dashboard**: red-yellow-green per-segment status updated every 6h
- **Roster manager**: CSV upload of 24 participants → auto-fills FS-2700-3b participant count, generates 24 individualized waiver PDFs

### 4.5 Mobile vs Desktop

**Desktop-first MVP, mobile-responsive throughout.** Trip leaders plan from laptops in the office or trailer; mobile is read-only on the trip. Native mobile (offline GPX, real-time location) is Phase 4 — until then we deep-link into Gaia/onX/Avenza for in-field navigation.

---

## 5. FREEMIUM CONVERSION STRATEGY

### 5.1 Tier Boundaries — Exact

| Capability | Free | Pro ($349/yr or $49/trip) | Outfitter ($899/yr) |
|---|---|---|---|
| Jurisdiction map + segment list | ✅ | ✅ | ✅ |
| Complete permit-requirement matrix | ✅ | ✅ | ✅ |
| Agency contact info + direct links | ✅ | ✅ | ✅ |
| Estimated total cost & timeline Gantt | ✅ | ✅ | ✅ |
| GPX import / export | ✅ (1 trip retained) | ✅ unlimited | ✅ unlimited |
| Pre-filled PDF applications (FS-2700, BLM 2930-1, state OHV) | — | ✅ | ✅ |
| State OHV checkout deep-links pre-filled | — | ✅ | ✅ |
| Calendar sync + multi-channel deadline alerts | — | ✅ | ✅ |
| Document vault + shareable links | — | ✅ (1 GB) | ✅ (10 GB) |
| Closure-watch + push alerts | — | ✅ | ✅ |
| Sheriff-notification automation | — | ✅ | ✅ |
| Post-trip compliance reporting (BLM post-use reports) | — | — | ✅ |
| COI broker handoff (K&K / RPS) | — | — | ✅ |
| Multi-trip dashboards / club roster mgmt | — | — | ✅ |
| Read-only API access for outfitter integrations | — | — | ✅ |
| White-label client portal | — | — | $1,499/yr add-on |

### 5.2 Pricing Logic

Benchmarks: onX Offroad Premium $34.99/yr (single state), Elite $99.99; Gaia GPS Premium $39.99/yr; Trails Offroad All-Access $39.99/yr. **Trailhead Permits is not a competitor to those apps — it's the layer above them.** Our user is doing $200–$500 in agency fees, $300–$1,200 in event-day insurance, and $0–$15,000 in trip costs; saving 10 hours of permit work and avoiding one missed deadline is worth $349 to a serious trip leader.

- **Per-trip $49** is the dominant onboarding SKU — friction-free for first-timers
- **Annual $349 Pro** breaks even at trip #8; targets organizers running 4+ trips/yr
- **Outfitter $899** matches what permitted commercial guides already pay for compliance software (Outfitter Connect, etc.)

### 5.3 Conversion Triggers — Where in the Flow

1. **First trigger**: After the Permit Matrix renders, an inline banner reads *"Generate all 7 applications, pre-filled for your roster — ready in 3 minutes."* CTA: $49 one-time or $349/yr.
2. **Second trigger**: When user clicks any "Get it yourself" link → modal: *"This is the BLM RAPTOR portal. We can pre-fill 80% of this form for you."*
3. **Third trigger**: When user navigates to "Deadlines" tab → soft paywall with first 2 deadlines visible ("T-180" / "T-120"), rest blurred.
4. **Fourth trigger**: 7 days before any T-30 deadline, free-tier email: *"Your BLM SRP application is due in 30 days. We'll fill it for you in 5 minutes."*

---

## 6. TELLURIDE-TO-MOAB FLAGSHIP DEMO — Detailed Spec

### 6.1 User Input

> *"I'm leading a 12-vehicle club run from Telluride, CO to Moab, UT in late July, non-commercial, 24 people total. We're going Telluride → over Imogene Pass to Ouray → over Ophir Pass back to the Telluride side → out Last Dollar Road → up the Rimrocker Trail to Moab. All Jeeps and Broncos, all street-legal plated. 6 of 12 vehicles are CO-resident, 4 from UT, 2 from CA."*

### 6.2 Step-by-Step Agent Flow

| t | Agent | Action | Output |
|---|---|---|---|
| t+0s | UI | Receives free-text + structured fields | trip_id created in Supabase |
| t+2s | Trip Intake (1.6-Lite) | Parses commercial=false, competitive=false, organized=true, vehicle_count=12, people=24, plated=12, mixed-residency | trip JSON |
| t+8s | Route Geocoding (1.6) | Resolves named passes to coordinates; uses corridor library to assemble GPX | GPX (~143 mi) |
| t+15s | Jurisdiction Detection (1.6) | Calls our `/gis/intersect` | 11 ordered segments (see §6.3) |
| t+25s | Rules Engine (1.6) | Runs JSON registry → 17 candidate requirements; LLM interpreter narrows 2 edge cases | candidate matrix |
| t+45s | Permit Research (1.6, browser) | Verifies BLM Moab FO 180-day window, BLM Uncompahgre FO contact, USFS GMUG contact, current UT OHV course URL | verified matrix, 3 minor fee corrections logged |
| t+60s | UI renders | Free-tier matrix + jurisdiction map | User sees value |
| (paid) | Application Generator (1.6-Max) | Pre-fills FS-2700-3b drafts, BLM Moab FO consultation request via RAPTOR pre-app, state OHV checkout deep-links | 5 PDFs + 16 deep-links + 24 waiver PDFs |
| (paid) | Deadline Tracker | Generates ICS feed + calendar | trip calendar |
| (paid) | Closure-Watch (Cloud Computer) | Begins 6-hourly polling for the route bbox until trip date | live monitoring |

### 6.3 Identified Jurisdictional Segments (Telluride → Moab, recommended late-July routing)

1. **Telluride town streets** — town OHV ban; plated vehicles only
2. **CO-145 to FSR 869 (Imogene)** — CDOT
3. **Imogene Pass / FSR 869** — USFS GMUG, **Norwood Ranger District** (Telluride side) → **Ouray Ranger District** (Ouray side) [note: Imogene Pass is subject to recurring closure due to slides; Closure-Watch must monitor]
4. **Ouray to Ophir Pass trailhead** — US-550 (CDOT), San Juan County briefly
5. **Ophir Pass / FSR 630** — USFS GMUG, Norwood RD ↔ USFS San Juan NF, Columbine RD
6. **CO-145 west to Last Dollar Road** — CDOT
7. **Last Dollar Road** — San Miguel County / BLM Uncompahgre FO mixed
8. **Rimrocker Trail east half** (Montrose CO → Naturita) — **BLM Uncompahgre FO** + Montrose County
9. **Rimrocker Trail middle** — crosses **BLM Grand Junction FO** briefly + small USFS GMUG-Paonia RD section
10. **Rimrocker Trail west half** (Paradox Valley → La Sal) — **BLM Moab FO** + USFS Manti-La Sal NF (Moab RD)
11. **La Sal Loop / US-191 into Moab** — UDOT, Grand County UT, BLM Moab FO

### 6.4 Permit Requirement Matrix Output

| # | Action | Why | Where | Deadline | Est. Cost |
|---|---|---|---|---|---|
| 1 | 12× CO OHV Permit (sticker) | Plated vehicles on designated OHV trails — Imogene/Ophir/Last Dollar/Rimrocker (CO portion) | CPW online | T-7d | 12 × $25.25 = **$303** |
| 2 | 12× UT Non-Resident OHV Permit | UT requires for non-UT-resident OHV use; applies to plated full-size as part of organized OHV use on Rimrocker UT half | ohv.utah.gov | T-21d (mailed permit) | 12 × $30 = **$360** |
| 3 | 24× UT OHV Education Course (adult) | Required for all OHV operators 18+ on UT public lands | ohv.utah.gov | T-21d | $0 (≈25 min/person) |
| 4 | Driver's-license + CO OHV liability insurance verification, **all 12 vehicles** | San Miguel/Ouray/San Juan/Hinsdale county Alpine Loop ordinance | (you certify) | pre-trip | $0 |
| 5 | BLM Moab FO **organized group consultation** via RAPTOR | Organized non-commercial group <25 vehicles is not a hard SRP trigger but Moab FO best-practice consult | permits.blm.gov/raptor | T-60d | **$0** (consult only) |
| 6 | BLM Uncompahgre FO courtesy notification | Same rationale, smaller program | RAPTOR or Montrose office | T-30d | $0 |
| 7 | USFS GMUG (Norwood + Ouray RD) courtesy notification | <75 participants — **no FS-2700-3b required** (24 < 75) but coordination recommended for trail conditions | district phone/email | T-30d | $0 |
| 8 | USFS Manti-La Sal (Moab RD) courtesy notification | Same | district phone/email | T-30d | $0 |
| 9 | San Miguel County Sheriff notification | Telluride dispatch / Imogene runs frequently see SAR | sheriff non-emergency line | T-7d | $0 |
| 10 | Grand County UT Sheriff notification | Moab area | sheriff non-emergency line | T-7d | $0 |
| 11 | Vehicle insurance card on hand for each vehicle | UT/CO statute | n/a | T-1d | varies |
| 12 | Optional: Canyonlands NP White Rim Day-Use permits | Only if user adds White Rim — quota 50/day, 3-vehicle group cap, 24h advance booking | recreation.gov | T-1d | $0 (with park entry $30/veh) |
| 13 | Optional: K&K event coverage COI | Recommended for 12-vehicle organized run; federal land managers may request when notified | K&K motorsports clubs program | T-30d | est. **$300–$700** |
| 14 | Roster (24 people, license #s, emergency contacts) | Required by FS-2700 if escalated; best-practice always | self-serve | T-7d | $0 |
| 15 | Waiver of liability — each participant | Enforceable in CO/UT (varies; gross-negligence carve-out) | self-serve | pre-trip | $0 |
| 16 | Tread Lightly! pledge for participants | Voluntary; strengthens defense if incident | treadlightly.org | pre-trip | $0 |
| 17 | Group separation discipline plan | Per Canyonlands rule (if added) and Moab FO best practice | self-serve | pre-trip | $0 |

**Total agency-fee estimate (without optional COI / White Rim): $663**
**With recommended COI: ~$963–$1,363**

### 6.5 Sample Pre-Filled Form Snippet — FS-2700-3b

```
APPLICANT NAME: [Trip leader full name from intake]
ORGANIZATION:   [Club name, e.g., "Telluride Trail Riders Inc."]
CONTACT EMAIL:  [Trip leader email]
PHONE:          [Trip leader phone]
PROPOSED USE:   Non-commercial organized 4WD group run, Telluride CO →
                Moab UT via Imogene/Ophir/Last Dollar/Rimrocker corridor.
PARTICIPANTS:   24 (12 vehicles × ≈2.0 occupants)
DATES:          July 24–27, 2026
NFS UNITS:      GMUG NF — Norwood RD; GMUG NF — Ouray RD;
                Manti-La Sal NF — Moab RD
PRIMARY ROUTES: FSR 869 (Imogene), FSR 630 (Ophir),
                Last Dollar Rd, Rimrocker Trail
FEES TO PARTICIPANTS:  None
PRIMARY PURPOSE:       Recreation only; no sale of goods/services
GROUP SIZE TRIGGER:    Below 75-person threshold (36 CFR 251.51)
                       — submitted as courtesy / coordination
INSURANCE:             K&K Insurance Group event policy COI attached
LEAVE NO TRACE PLAN:   Attached (auto-generated from Tread Lightly! template)
EMERGENCY CONTACT:     [On file]
```

### 6.6 Sample Deadline Calendar (T-90 to T+30)

```
T-90 May 25  ⚪ Open BLM Moab FO RAPTOR consult ticket
T-60 Jun 24  🟡 Submit BLM courtesy notifications (Moab + Uncompahgre FO)
T-45 Jul  9  🟡 Order 12× UT Non-Resident OHV permits (allow 20 biz days)
T-30 Jul 24  🟡 Email USFS GMUG + Manti-La Sal RD; request K&K COI quote
T-21 Aug  2  🟠 24× participants complete UT OHV course
T-14 Aug  9  🟠 Buy 12× CO OHV permits (instant); finalize roster
T-7  Aug 16  🔴 Sheriff notifications (San Miguel + Grand UT); print all PDFs
T-1  Aug 22  🔴 Final closure check; participant briefing
T+0  Aug 23  🟢 TRIP START
T+7  Aug 30  ⚪ Trip-leader debrief upload (photos + condition report)
T+14 Sep  6  ⚪ Optional: voluntary post-use report to Moab FO (positive PR)
```

### 6.7 The Exact Upgrade Moment

The conversion happens at **t+60s in the demo flow** — the moment the Free Permit Matrix has rendered. The user has just seen 17 line items they didn't know about. The CTA reads:

> **"You'll need to fill 5 PDFs, 16 state OHV checkouts, 2 county notifications, and produce 24 waivers. We've already drafted them — sign in to download the zip ($49 one-time, or $349/yr unlimited)."**

This is the highest-tension moment in the funnel: maximal awareness of complexity, minimal friction to the solution.

---

## 7. PHASED BUILD ROADMAP

| Phase | Weeks | Goals | Exit criteria |
|---|---|---|---|
| **Phase 0 — Spike** | 1–2 | Prove Manus agents can call our PostGIS gateway and overlay a GPX on PAD-US 4.1 + BLM SMA + USFS MVUM, returning ordered segments. Build single throwaway Skill. | A Telluride→Moab GPX produces correct 11-segment list ≥95% of the time; cost <$0.50 in Manus credits |
| **Phase 1 — MVP** | 3–8 | Telluride→Moab flagship live; 5 core agents (Intake, Geocoding, Jurisdiction, Rules, Permit Research, App Generator, Deadline Tracker — call it 7); freemium gate with Stripe; ~120 rules covering corridor; 100 hand-picked beta users | 25 paid conversions, NPS >40, <2% rule-drift complaints |
| **Phase 2 — 8-state expansion** | 9–16 | All 8 states; ~600 rules; Closure-Watch live; basic Document Vault; quarterly auto-update pipeline; mobile-responsive | 500 paid users; 1 outfitter integration |
| **Phase 3 — Outfitter & B2B** | 17–24 | Insurance broker partnership (K&K licensed sub-agent); multi-trip dashboards; club/team accounts; Outfitter $899 tier; read-only API | $20k MRR; 10 outfitter accounts |
| **Phase 4 — Native mobile + offline** | 25+ | iOS/Android wrapping the Mapbox stack; offline GPX cache; real-time route monitoring with Garmin inReach webhook | Mobile DAU/WAU >25% |

---

## 8. TECHNICAL RISK & MITIGATION

| Risk | Mitigation |
|---|---|
| **RAPTOR has no submission API**; browser-only | Permit Research Agent uses Manus's browser tool to *read* RAPTOR for verification only. Application Generator produces print-ready PDFs and a step-by-step "paste-this-into-RAPTOR" walkthrough. **We never auto-submit on the user's behalf** — same model as TurboTax (prepares; user files). This is also our ToS posture. |
| **Manus browser ToS / agency website ToS** | Read-only verification of public pages is consistent with `robots.txt` for `blm.gov`, `fs.usda.gov`, and most state OHV portals as of May 2026. We rate-limit (max 1 req/sec/site), use a Trailhead-Permits user-agent string, and **never** bypass authentication. We retain copies of agency robots.txt files quarterly as legal evidence. |
| **USFS still uses paper FS-2700 forms** | We use `pdf-lib` in Manus's sandbox to fill the official OMB-approved fillable PDFs, then deliver flattened PDFs ready for email/upload to the responsible district. Form template versions are tracked; FS revises forms on a multi-year cycle (last major ICR revision Oct 2024). |
| **50 independent state OHV checkouts** | We do *not* attempt to act as merchant of record. Application Generator outputs pre-filled deep-links (URL parameters where supported, query-string for state portals that allow it; otherwise clipboard-copy payloads with one-click hand-off). Stripe is used only for *our* subscription, not state fees. |
| **Tribal lands as hard lockout** | Jurisdiction Detection treats tribal LAR as a HARD STOP class. UI shows full-screen red modal with tribe name, sovereignty disclaimer, link to tribe's recreation/permit office (where exists), and a **"Re-route my trip"** button. No permit forms are ever generated. This is non-negotiable. |
| **Data accuracy / liability** | (See §11.) Every matrix row carries a `last_verified` timestamp + source URL. Free tier shows the timestamps prominently. ToS and the in-app footer state that we are permit-preparation software, not a permit broker, and the user is solely responsible for verification before submission. |
| **PII in rosters / waivers** | All roster data encrypted at rest (Supabase KMS) and in transit. Manus sees only redacted/hashed roster summaries (counts + states of residence) for rules logic; full roster is touched only by App Generator inside the Manus sandbox, and Manus's session VM is destroyed at task end. We mirror to our own object storage immediately. |
| **Waiver enforceability variance** | Waiver template includes state-specific carve-outs (CO gross-negligence, MT public-policy limits, NM "tort claims" precedent). We label every waiver "general template — consult counsel for high-risk events" and partner with one specialist sports/recreation attorney for $500/yr per-club legal review add-on (Phase 3). |
| **Manus credit unpredictability** | Hard cap at task creation: pass `step_limit` and `cost_limit` (both supported in Manus API). Cache aggressively (jurisdictional intersections cached by GPX hash). Use `1.6-Lite` (50% discount) for everything except final application generation. Budget per free trip: **<150 credits**; per paid trip: **<800 credits**. At $0.01/credit blended, gross margin per Pro $349 sub remains >85%. |
| **Manus ownership uncertainty** (Meta deal blocked) | Architecture is portable: every Manus agent action is wrapped in a thin abstraction layer; if Manus disappears, swap to OpenAI Assistants, Claude Agent SDK, or self-hosted CrewAI in 2–3 weeks. Skills are written in Anthropic's open Agent Skills standard, which is portable to Claude. |

---

## 9. INTEGRATION PARTNERS TO PURSUE

| Partner | Why | Path |
|---|---|---|
| **K&K Insurance** (motorsports events & car clubs program, since 1952) | Established COI workflow for off-road clubs; they already issue COIs to permitted commercial outfitters | Referral partnership Phase 2; licensed sub-broker arrangement Phase 3 |
| **American Specialty / RPS / Markel** (motorsports) | Backups; some offer car-club mobile-equipment liability that K&K does not | Maintain quote APIs; let user choose |
| **Outdoor Insurance Group** | Outfitter-guide specialist | Phase 3 |
| **Mapbox** | Map tiles + Directions API | Standard SaaS; budget $300–$1,500/mo at scale |
| **CalTopo** | Best-in-class for SAR-quality topo + custom layer hosting | API access for power users; "Open in CalTopo" deep link in Pro |
| **Avenza Maps** | Holds the official MVUM PDFs USFS rangers actually carry | "Send to Avenza" deep link is high-value for paid users |
| **Gaia GPS / onX Offroad / Trails Offroad** | GPX import sources | Pursue Trails Offroad first (smaller, more partnership-friendly; $39.99/yr All-Access; already integrates with Jeep uConnect). onX is owned by Outside Inc. (parent of Gaia) — pursue through corp dev, multi-quarter |
| **BlueRibbon Coalition** | OHV access advocacy; their members are exactly our power users | Co-marketing; member discount |
| **Tread Lightly!** | Stewardship; their pledge is widely accepted | Embed pledge into every paid waiver pack |
| **UFWDA (United Four Wheel Drive Associations)** | National 4WD club federation | Member-club discount, conference presence |
| **SEMA** | Aftermarket industry; lobbying clout | Educational webinar Phase 2 |
| **Overland Expo** (West May, Mountain West Aug, East Oct, Pacific Nov) | Largest gatherings of our buyers | Booth + workshop "How to permit a 12-vehicle club run" |
| **REALM** (Real Estate Adventure & Luxury Marketing) / **Compass agents in CO/UT** | Surprise-fit channel: agents selling Telluride/Moab adobe/ranch property entertain HNW clients with curated 4x4 trips and need bulletproof permits | Phase 2 referral program; co-branded landing page |
| **Easter Jeep Safari (Moab)** | The cultural epicenter — biggest single test event | March 2027 paid sponsorship + on-site demo lounge |

---

## 10. GO-TO-MARKET FOR THE TELLURIDE-MOAB DEMO

### 10.1 Launch Sequence

1. **Week -2**: Soft-launch landing page (`trailheadpermits.com`) with Telluride→Moab interactive demo (pre-baked, no login required). Email capture only.
2. **Week 0**: 90-second video demo — "We just permitted a 12-vehicle Telluride-to-Moab run in 4 minutes." Posted simultaneously to LinkedIn (Rick), YouTube, and the BlueRibbon Coalition Slack.
3. **Week +1**: LinkedIn longform from Rick: *"Why permitting a Western 4x4 trip in 2026 is harder than your trip is."* Cites EXPLORE Act Title III, CA AB 232, Utah's mandatory OHV Education Course.
4. **Week +2**: Cold-email 50 4x4 club presidents (CO/UT) and 12 known overland event organizers (Overland Expo speakers, Easter Jeep Safari trail bosses) with personalized free Pro-tier comp.
5. **Week +4**: Press: *Expedition Portal*, *FourWheeler*, *Adventure Journal*, *Outside* (Outside owns Gaia — careful framing as "complement, not competitor").
6. **Week +6**: First webinar — "How to permit an organized run under the EXPLORE Act."
7. **Week +8**: Open SEO content moat (see 10.4).

### 10.2 Initial Test Users

- 4x4 club presidents in San Miguel, Grand-CO, Grand-UT (~25 known clubs)
- Overland event organizers (~12 known)
- REALM members in Telluride, Aspen, Moab, Park City
- Compass top-1% agents in CO/UT mountain markets
- 5 outfitter-guides operating SRPs in Moab FO (current customers of paper-form misery)

### 10.3 Pricing Experiments

- A/B Pro annual: $299 vs $349 vs $399 in first 60 days; expect $349 to win (close to onX Elite × 3.5 anchor)
- Per-trip: $49 vs $79 — the $49 ratchets in price-anchored conversions; $79 likely too steep for first-timer
- "Bring your club" referral: 30% off Pro for 3 months when 5+ club members sign up

### 10.4 Content Moat — The Rules Database Itself

Publish the **public-facing portion** of the rules registry as a free, SEO-optimized resource: `/rules/blm/moab-fo`, `/rules/usfs/gmug-norwood-rd`, `/rules/state/utah-ohv-non-resident`, `/rules/county/san-miguel-co-alpine-loop`. Each page is a curated, citation-rich human-readable summary of one rule, updated quarterly. By month 12, this is the highest-ranking content set on Google for these queries — the rules database becomes the proprietary moat *because it's the most current*, not because it's hidden.

### 10.5 Defensibility Against onX / Gaia

- **onX/Gaia are mapping companies; Trailhead Permits is a workflow company.** Different muscle.
- onX Elite ($99.99/yr) and Gaia Premium ($39.99/yr) compete for the *navigation* dollar; we compete for the *compliance* dollar. Both can coexist on a power user.
- Time-to-feature parity if onX or Gaia decided to compete: 18–30 months. Reasoning: neither company has agency-relationship infrastructure, neither has insurance broker partnerships, and the rules database represents 1,500–2,500 hours of ongoing curation.
- **Insurance & sheriff-notification automation is the deepest moat** — neither competitor can easily reach this without a P&C broker license partnership.
- Reasonable 24–36-month moat assumption; aggressive M&A by month 18 is the rational acquirer behavior.

---

## 11. REGULATORY / LIABILITY ARCHITECTURE FOR THE APP ITSELF

### 11.1 Positioning

Single, consistent positioning everywhere user-facing and in legal docs: **"Trailhead Permits is permit-preparation software. We do not file, broker, or guarantee permits. The user remains solely responsible for submission, accuracy, and compliance."** This mirrors TurboTax / Avalara / DocuSign positioning and is the most defensible posture.

### 11.2 ToS Required Clauses

1. **Service description**: software-only; not a law firm, broker, or government affiliate
2. **Data accuracy**: "best efforts; rules database is updated quarterly; user must verify with the issuing agency before submission"
3. **No legal advice**: classic disclaimer; users with novel cases referred to counsel
4. **No success/approval guarantee**: agency permit decisions are at agency discretion
5. **Limitation of liability**: capped at fees paid in trailing 12 months; no consequential damages
6. **Indemnification by user** for agency penalties resulting from inaccurate input
7. **Governing law**: Colorado (Rick's home jurisdiction) with arbitration in Denver
8. **Service interruption**: explicit no-liability for closures, weather changes, or agency-side outages affecting trip
9. **Tribal sovereignty acknowledgement**: explicit statement that we provide *no* services for trips traversing tribal land without that tribe's prior authorization
10. **Insurance broker disclosure**: COI services in Phase 3 are provided exclusively through licensed P&C broker partners (K&K et al.); Trailhead Permits is not the broker of record

### 11.3 Insurance & Broker Licensing

We do **not** underwrite, quote, or bind any insurance directly. The Insurance Broker Agent (Phase 3) is a thin facilitation layer that:
- Collects user info into a structured request
- Submits the request to a partner broker (K&K Sports, Leisure & Entertainment RPG; American Specialty; or RPS) via that broker's standard Form-B equivalent
- Returns the broker's quote unchanged

Trailhead Permits earns a referral fee disclosed in the user flow. This avoids state P&C licensing requirements (which differ across all 50 states). If volume justifies, Phase 4 brings on a Resident Agent of Record arrangement with a single licensed sub-agent.

### 11.4 Tribal Sovereignty UI Hard-Stops

When Jurisdiction Detection flags `tribal_lockout: true`:
- Full-screen red modal, not dismissible by accident
- Headline: "Your route crosses [Tribe Name] sovereign land."
- Subtext: "We cannot prepare permits for travel across tribal nations. Sovereignty means each tribe sets its own rules. If you intend to traverse, you must contact the tribe's relevant office directly. Otherwise, we'll re-route you."
- Two buttons: **"Contact [Tribe] directly"** (link to tribe's website) and **"Re-route around tribal land"** (sends GPX back to Route Geocoding with avoid-polygon constraint)
- This event is logged immutably for legal evidence

### 11.5 Data Privacy & Roster Security

- Roster PII (names, license #s, emergency contacts) classified as **Tier 1 sensitive**: encrypted at rest with KMS, encrypted in transit (TLS 1.3), accessible only via signed URLs with 7-day max TTL
- Users can request export and deletion at any time (GDPR-style, even though most users are US — establishes good practice)
- Manus's 48h file auto-delete becomes a *feature*, not a bug: full rosters live in our Supabase, not in Manus's sandbox

### 11.6 Waiver Enforceability

- Waiver template state-conditioned at generation time based on **trip start state** + **participant residence state**
- Carve-outs encoded for: CO (gross negligence cannot be waived), MT (public-policy limits), NM (tort-claims precedent), CA (express-assumption-of-risk language required)
- Bold acknowledgement boxes (multiple initials) for inherently risky off-road maneuvers
- "Consult counsel" disclaimer at the top of every waiver pack
- Phase 3 add-on: legal review by partner sports/recreation attorney for $500/yr/club

---

## 12. SPECIFIC MANUS PLATFORM IMPLEMENTATION GUIDANCE

### 12.1 What Manus Can Actually Deploy (May 2026)

| Capability | Verdict | Notes |
|---|---|---|
| Generate full-stack web apps via prompt | ✅ Yes | Manus 1.5+ ships with frontend, backend, DB, Stripe sandbox, auth, custom domain, exportable code via GitHub |
| Persistent hosting | ⚠️ Limited | Apps run on Manus's managed infra; hosting is included in subscription, but you don't control the runtime, autoscaling, or SLOs. **For a freemium consumer app with paying customers, Rick should export and host on Vercel + Supabase.** |
| Persistent execution | ✅ via Cloud Computer (launched Apr 30, 2026) | 24/7 Ubuntu instance per user; Basic/Standard/Advanced tiers; SSH + web terminal |
| Third-party API calls | ✅ | Custom REST connector with secrets management; Manus stores keys server-side |
| Multi-agent orchestration native | ⚠️ Partial | "Wide Research" spawns parallel general-purpose subagents, but no named-role supervisor. **Architect supervisor pattern manually via Skills + Projects** |
| Pricing model fit for freemium SaaS | ❌ Poor as direct host | $0.01/credit consumer pricing; complex tasks 500–1,000 credits; 1,000 free starter credits = ~1–2 free tasks per user. **Rick must operate Manus as backend infrastructure with his own freemium tier on top — not pass Manus credits 1:1.** |
| Documented similar multi-agent business apps | Few public; known examples include Manus-built rental-property analysis dashboards, market-research tools, internal SaaS tools. No published off-road permit precedent. | First-mover advantage in this vertical |

### 12.2 Recommended Hybrid Architecture (Final)

```
┌─────────────────────────────────────────────────────────────┐
│  Browser (desktop-first, mobile-responsive)                 │
│  React + Mapbox GL JS + shadcn/ui                          │
└─────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────┐
│  Next.js (App Router) on Vercel                             │
│  - Auth (Supabase Auth)                                     │
│  - Stripe billing (subscription + per-trip)                 │
│  - REST API: /api/trip, /api/matrix, /api/agent-callback   │
└─────────────────────────────────────────────────────────────┘
                              │
                ┌─────────────┼─────────────┐
                ▼             ▼             ▼
   ┌───────────────────┐  ┌──────────┐  ┌──────────────────┐
   │  Supabase Postgres│  │  Redis   │  │   Manus API v2   │
   │  + PostGIS        │  │  cache   │  │  api.manus.ai/v1 │
   │  + pgvector       │  └──────────┘  └──────────────────┘
   │  + Storage (S3)   │                        │
   └───────────────────┘                        ▼
                                  ┌──────────────────────────┐
                                  │  Manus Project per trip  │
                                  │  + Skills (jurisdiction, │
                                  │    rules, app-gen, etc.) │
                                  │  + Custom Connector to   │
                                  │    our /agent/v1 gateway │
                                  │  + Cloud Computer for    │
                                  │    Closure-Watch         │
                                  └──────────────────────────┘
                                              │
                                              ▼
                                  ┌──────────────────────────┐
                                  │ External services Manus  │
                                  │ accesses:                │
                                  │ - RIDB API               │
                                  │ - BLM/USFS/State ArcGIS  │
                                  │ - InciWeb (browser tool) │
                                  │ - RAPTOR (browser, read) │
                                  │ - K&K (Phase 3)          │
                                  └──────────────────────────┘
```

### 12.3 Sample Manus API Call from Next.js

```typescript
// app/api/trip/[id]/run/route.ts
const response = await fetch('https://api.manus.ai/v1/tasks', {
  method: 'POST',
  headers: { 'API_KEY': process.env.MANUS_API_KEY!, 'Content-Type': 'application/json' },
  body: JSON.stringify({
    prompt: `/intake then /geocode-route then /detect-jurisdictions
             then /apply-rules then /verify-current — TRIP_ID=${tripId}`,
    agentProfile: 'manus-1.6',           // 1.6-Lite for intake-only flows
    taskMode: 'agent',
    projectId: trip.manusProjectId,      // persistent project per trip
    files: [{ file_id: trip.gpxFileId }],
    metadata: { stepLimit: 30, costLimit: 800 },
    webhook: { url: `${process.env.APP_URL}/api/agent-callback` }
  })
});
```

The webhook handler updates the Supabase row, advances trip state, and emits a server-sent event to the user's browser so the matrix renders progressively as agents complete.

---

## 13. SYNTHESIS — 7-Day, 30-Day, 90-Day Action Plan for Rick

### Next 7 days

1. **Day 1–2**: Create Manus Pro account ($40 tier — gets `manus-1.6` access, 7-day full trial, 8,000 credits). Stand up the Telluride→Moab corridor as a Manus Project. Manually iterate the prompt to produce one valid 11-segment jurisdiction breakdown. Goal: prove the agent + browser tool can read RAPTOR.
2. **Day 2–3**: Buy `trailheadpermits.com` (or alternate domain). Spin up Vercel + Supabase, install PostGIS extension. Download PAD-US 4.1 state-level GDB for Colorado and Utah; `ogr2ogr` into PostGIS.
3. **Day 4–5**: Write the first Manus Skill — `detect-jurisdictions` — pointed at a stub Vercel endpoint that does the actual ST_Intersects call. Confirm round-trip works end-to-end.
4. **Day 6–7**: Write the first 30 rules in `rules.v2026Q2.json` covering only the Telluride→Moab corridor. Hand-test against the demo trip.

### Next 30 days

1. **Week 2**: Stand up the Mapbox-based map UI. Render PAD-US tinting + GPX route. Solo deploy.
2. **Week 3**: Build the 7 MVP agents as Skills. Wire Trip Orchestrator Project. Pass Telluride→Moab through end-to-end producing the matrix in §6.4.
3. **Week 4**: Stripe integration; Free vs Pro gate; email capture; PDF generation for FS-2700-3b. Recruit 5 friendly beta trip leaders.

### Next 90 days

1. **Weeks 5–8**: Polish the flagship demo. Public soft-launch with 90-second video on LinkedIn. Onboard 25 paid users. Conversion-rate target: 8% from free matrix to $49 trip.
2. **Weeks 9–10**: Expand rule registry from ~120 → ~300 rules covering CO/UT/AZ public lands and the most-trafficked BLM Field Offices (Moab, Uncompahgre, Grand Junction, Tucson, Phoenix, Cedar City).
3. **Weeks 11–12**: Closure-Watch via Cloud Computer. Sheriff-notification automation. Push tier to $349 annual.
4. **Week 13**: Apply to speak at Overland Expo Mountain West (Aug 2026). Begin K&K partnership conversation. Cold-email 50 4x4 club presidents with comp Pro accounts.

### The single most important metric

**Time-to-Permit-Matrix** — measured from URL visit to the moment a fully-rendered, citation-rich 17-row matrix appears for a Telluride→Moab demo trip. Target: **under 90 seconds**. This is the demo moment. Optimize ruthlessly.

---

## Caveats

- **Manus ownership status is unresolved as of May 10, 2026.** Meta announced acquisition Dec 2025; China's MOFCOM blocked the deal Apr 27, 2026; product continues to operate from Singapore-based Butterfly Effect entity. The architectural recommendation (Manus as backend, abstraction layer for portability) explicitly hedges against this — if Manus is sold, sunset, or pivots, swapping to Claude Agent SDK or OpenAI Assistants is a 2–3 week migration, not a rebuild.
- **EXPLORE Act Title III implementation is fluid.** RAPTOR launched its updated SRP categories Feb 2, 2026; agency staffing reductions (~25% cuts at NPS and USFS since early 2025, per Outdoor Alliance Congressional testimony) are slowing implementation. Some rule changes are still landing through 2026; the rules registry needs the human-in-the-loop quarterly review pipeline more than ever.
- **Some pricing data points reported in this plan reflect online aggregator sources** (Lindy, Get AI Perks, NoCode MBA, Fello AI) which describe Manus credit costs and consumer-tier pricing. Manus's own pricing page reflects a Free / Pro / Team structure with the same general numbers but does not always publish per-credit costs. Rick should verify current pricing directly at `manus.im/pricing` before signing infrastructure commitments.
- **The Telluride→Moab specific permit counts (12 CO OHV, 12 UT non-resident, 24 education courses, etc.) assume the user's vehicles are plated street-legal full-size 4x4s.** If any vehicle is non-plated OHV (UTV/SxS), additional Colorado registration applies; if any rider is under 18, the Utah Youth course ($35) is required. The Rules Engine handles these branches; the demo flow above represents the most common organized-club scenario.
- **The Imogene Pass / Black Bear Pass corridor has experienced repeated mid-summer closures** due to monsoon-related slides (most recently 2024). The flagship demo should default to the Imogene/Ophir routing but Closure-Watch must surface live status; if Imogene is closed, the Rules Engine needs a fallback alpine routing (Black Bear is one-way Red Mountain → Telluride, requires more skill, and is San Miguel County's most-rescued pass — handle with explicit warnings).
- **Insurance broker integration (Phase 3) requires partnership-and-licensing work that is not technical.** K&K, RPS, and Outdoor Insurance Group all maintain proprietary quote systems that require human onboarding. Budget 8–12 weeks of partnership negotiation in Phase 3 timeline.
- **The rule registry version numbers used here (`v2026Q2`) are illustrative.** Establish the actual versioning convention in Phase 0 so Phase 1 rules ship with stable IDs.
- **The recommended pricing ($49 trip / $349 Pro / $899 Outfitter) is a starting hypothesis, not a tested anchor.** Run A/B tests immediately; the trip-leader persona is unusually price-tolerant for a *time-saving* product but unusually price-resistant for a *navigation* product, and our framing must consistently emphasize compliance and time savings, not maps.