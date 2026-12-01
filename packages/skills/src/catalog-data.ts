// Generated from github.com/anthropics/skills and github.com/openai/skills (2026-12-01).
// Regenerate with scripts/skills-catalog.mjs; review licence changes before committing.

/** One skill rewire can install on request from its official repo (design decision #48). */
export type CatalogEntry = {
  /** `<publisher>/<name>`: two publishers ship a `pdf` and a `skill-creator`. */
  id: string;
  name: string;
  publisher: "anthropic" | "openai";
  /** GitHub `owner/repo`. */
  repo: string;
  /** The skill directory in that repo. */
  path: string;
  /** As its LICENSE file reads (SPDX id, or the vendor whose terms apply). */
  license: string;
  /**
   * The skill's own description (an excerpt, under its licence; see NOTICE), or rewire's own
   * summary when the skill is not under an open licence.
   */
  description: string;
  /** Terms a user accepts by installing it, shown before the install (a URL). */
  terms?: string;
  /** Its publisher calls it a beta that may change or be withdrawn. */
  beta?: true;
};

export const SKILL_CATALOG: readonly CatalogEntry[] = [
  {
    id: "anthropic/academy-guide",
    name: "academy-guide",
    publisher: "anthropic",
    repo: "anthropics/skills",
    path: "skills/academy-guide",
    license: "Apache-2.0",
    description:
      'Stop and check this skill before finishing any reply to a question about how to use Claude or a Claude product — it recommends matching courses, tutorials, and use cases from Claude Academy (academy.claude.com), Anthropic\'s learning hub. Trigger on: "how do I", "how can I", "getting started with"…',
  },
  {
    id: "anthropic/algorithmic-art",
    name: "algorithmic-art",
    publisher: "anthropic",
    repo: "anthropics/skills",
    path: "skills/algorithmic-art",
    license: "Apache-2.0",
    description:
      "Creating algorithmic art using p5.js with seeded randomness and interactive parameter exploration. Use this when users request creating art using code, generative art, algorithmic art, flow fields, or particle systems. Create original algorithmic art rather than copying existing artists' work to…",
  },
  {
    id: "anthropic/brand-guidelines",
    name: "brand-guidelines",
    publisher: "anthropic",
    repo: "anthropics/skills",
    path: "skills/brand-guidelines",
    license: "Apache-2.0",
    description:
      "Applies Anthropic's official brand colors and typography to any sort of artifact that may benefit from having Anthropic's look-and-feel. Use it when brand colors or style guidelines, visual formatting, or company design standards apply.",
  },
  {
    id: "anthropic/canvas-design",
    name: "canvas-design",
    publisher: "anthropic",
    repo: "anthropics/skills",
    path: "skills/canvas-design",
    license: "Apache-2.0",
    description:
      "Create beautiful visual art in .png and .pdf documents using design philosophy. You should use this skill when the user asks to create a poster, piece of art, design, or other static piece. Create original visual designs, never copying existing artists' work to avoid copyright violations.",
  },
  {
    id: "anthropic/claude-api",
    name: "claude-api",
    publisher: "anthropic",
    repo: "anthropics/skills",
    path: "skills/claude-api",
    license: "Apache-2.0",
    description:
      'Reference for the Claude API / Anthropic SDK — model ids, pricing, params, streaming, tool use, MCP, agents, caching, token counting, model migration. TRIGGER — read BEFORE opening the target file; don\'t skip because it "looks like a one-liner" — whenever: the prompt names Claude/Anthropic in any…',
  },
  {
    id: "anthropic/discernment-nudge",
    name: "discernment-nudge",
    publisher: "anthropic",
    repo: "anthropics/skills",
    path: "skills/discernment-nudge",
    license: "Apache-2.0",
    description:
      "After you give a substantive answer or draft that the user may act on — advice or recommendations, drafted artifacts such as goals, plans, pitches, proposals, or emails, estimates or projections, analysis or interpretation of data, factual claims they may rely on, or a multi-step argument — invok…",
  },
  {
    id: "anthropic/docx",
    name: "docx",
    publisher: "anthropic",
    repo: "anthropics/skills",
    path: "skills/docx",
    license: "Apache-2.0",
    description:
      "Use this skill whenever the user wants to create, read, edit, or manipulate Word documents (.docx files) or Word templates (.dotx files). Triggers include: any mention of 'Word doc', 'word document', '.docx', '.dotx', or requests to produce professional documents with formatting like tables of co…",
  },
  {
    id: "anthropic/frontend-design",
    name: "frontend-design",
    publisher: "anthropic",
    repo: "anthropics/skills",
    path: "skills/frontend-design",
    license: "Apache-2.0",
    description:
      "Guidance for distinctive, intentional visual design when building new UI or reshaping an existing one. Helps with aesthetic direction, typography, and making choices that don't read as templated defaults.",
  },
  {
    id: "anthropic/internal-comms",
    name: "internal-comms",
    publisher: "anthropic",
    repo: "anthropics/skills",
    path: "skills/internal-comms",
    license: "Apache-2.0",
    description:
      "A set of resources to help me write all kinds of internal communications, using the formats that my company likes to use. Claude should use this skill whenever asked to write some sort of internal communications (status reports, leadership updates, 3P updates, company newsletters, FAQs, incident…",
  },
  {
    id: "anthropic/mcp-builder",
    name: "mcp-builder",
    publisher: "anthropic",
    repo: "anthropics/skills",
    path: "skills/mcp-builder",
    license: "Apache-2.0",
    description:
      "Guide for creating high-quality MCP (Model Context Protocol) servers that enable LLMs to interact with external services through well-designed tools. Use when building MCP servers to integrate external APIs or services, whether in Python (FastMCP) or Node/TypeScript (MCP SDK).",
  },
  {
    id: "anthropic/pdf",
    name: "pdf",
    publisher: "anthropic",
    repo: "anthropics/skills",
    path: "skills/pdf",
    license: "Apache-2.0",
    description:
      "Use this skill whenever the user wants to do anything with PDF files. This includes reading or extracting text/tables from PDFs, combining or merging multiple PDFs into one, splitting PDFs apart, rotating pages, adding watermarks, creating new PDFs, filling PDF forms, encrypting/decrypting PDFs,…",
  },
  {
    id: "anthropic/pptx",
    name: "pptx",
    publisher: "anthropic",
    repo: "anthropics/skills",
    path: "skills/pptx",
    license: "Apache-2.0",
    description:
      "Use this skill any time a .pptx or .potx file is involved in any way — as input, output, or both. This includes: creating slide decks, pitch decks, or presentations; reading, parsing, or extracting text from any .pptx or .potx file (even if the extracted content will be used elsewhere, like in an…",
  },
  {
    id: "anthropic/skill-creator",
    name: "skill-creator",
    publisher: "anthropic",
    repo: "anthropics/skills",
    path: "skills/skill-creator",
    license: "Apache-2.0",
    description:
      "Create new skills, modify and improve existing skills, and measure skill performance. Use when users want to create a skill from scratch, edit, or optimize an existing skill, run evals to test a skill, benchmark skill performance with variance analysis, or optimize a skill's description for bette…",
  },
  {
    id: "anthropic/slack-gif-creator",
    name: "slack-gif-creator",
    publisher: "anthropic",
    repo: "anthropics/skills",
    path: "skills/slack-gif-creator",
    license: "Apache-2.0",
    description:
      'Knowledge and utilities for creating animated GIFs optimized for Slack. Provides constraints, validation tools, and animation concepts. Use when users request animated GIFs for Slack like "make me a GIF of X doing Y for Slack.',
  },
  {
    id: "anthropic/theme-factory",
    name: "theme-factory",
    publisher: "anthropic",
    repo: "anthropics/skills",
    path: "skills/theme-factory",
    license: "Apache-2.0",
    description:
      "Toolkit for styling artifacts with a theme. These artifacts can be slides, docs, reportings, HTML landing pages, etc. There are 10 pre-set themes with colors/fonts that you can apply to any artifact that has been creating, or can generate a new theme on-the-fly.",
  },
  {
    id: "anthropic/web-artifacts-builder",
    name: "web-artifacts-builder",
    publisher: "anthropic",
    repo: "anthropics/skills",
    path: "skills/web-artifacts-builder",
    license: "Apache-2.0",
    description:
      "Suite of tools for creating elaborate, multi-component claude.ai HTML artifacts using modern frontend web technologies (React, Tailwind CSS, shadcn/ui). Use for complex artifacts requiring state management, routing, or shadcn/ui components - not for simple single-file HTML/JSX artifacts.",
  },
  {
    id: "anthropic/webapp-testing",
    name: "webapp-testing",
    publisher: "anthropic",
    repo: "anthropics/skills",
    path: "skills/webapp-testing",
    license: "Apache-2.0",
    description:
      "Toolkit for interacting with and testing local web applications using Playwright. Supports verifying frontend functionality, debugging UI behavior, capturing browser screenshots, and viewing browser logs.",
  },
  {
    id: "anthropic/xlsx",
    name: "xlsx",
    publisher: "anthropic",
    repo: "anthropics/skills",
    path: "skills/xlsx",
    license: "Apache-2.0",
    description:
      "Use this skill any time a spreadsheet file is the primary input or output. This means any task where the user wants to: open, read, edit, or fix an existing .xlsx, .xlsm, .xltx, .csv, or .tsv file (e.g., adding columns, computing formulas, formatting, charting, cleaning messy data); create a new…",
  },
  {
    id: "openai/imagegen",
    name: "imagegen",
    publisher: "openai",
    repo: "openai/skills",
    path: "skills/.system/imagegen",
    license: "Apache-2.0",
    description:
      "Generate or edit raster images when the task benefits from AI-created bitmap visuals such as photos, illustrations, textures, sprites, mockups, or transparent-background cutouts. Use when Codex should create a brand-new image, transform an existing image, or derive visual variants from references…",
  },
  {
    id: "openai/openai-docs",
    name: "openai-docs",
    publisher: "openai",
    repo: "openai/skills",
    path: "skills/.system/openai-docs",
    license: "Apache-2.0",
    description:
      "Use when the user asks how to build with OpenAI products or APIs, asks about Codex itself or choosing Codex surfaces, needs up-to-date official documentation with citations, help choosing the latest model for a use case, or model upgrade and prompt-upgrade guidance; use OpenAI docs MCP tools for…",
  },
  {
    id: "openai/plugin-creator",
    name: "plugin-creator",
    publisher: "openai",
    repo: "openai/skills",
    path: "skills/.system/plugin-creator",
    license: "Apache-2.0",
    description:
      "Create and scaffold plugin directories for Codex with a required `.codex-plugin/plugin.json`, optional plugin folders/files, and baseline placeholders you can edit before publishing or testing. Use when Codex needs to create a new local plugin, add optional plugin structure, or generate or update…",
  },
  {
    id: "openai/skill-creator",
    name: "skill-creator",
    publisher: "openai",
    repo: "openai/skills",
    path: "skills/.system/skill-creator",
    license: "Apache-2.0",
    description:
      "Guide for creating effective skills. This skill should be used when users want to create a new skill (or update an existing skill) that extends Codex's capabilities with specialized knowledge, workflows, or tool integrations.",
  },
  {
    id: "openai/skill-installer",
    name: "skill-installer",
    publisher: "openai",
    repo: "openai/skills",
    path: "skills/.system/skill-installer",
    license: "Apache-2.0",
    description:
      "Install Codex skills into $CODEX_HOME/skills from a curated list or a GitHub repo path. Use when a user asks to list installable skills, install a curated skill, or install a skill from another repo (including private repos).",
  },
  {
    id: "openai/aspnet-core",
    name: "aspnet-core",
    publisher: "openai",
    repo: "openai/skills",
    path: "skills/.curated/aspnet-core",
    license: "Apache-2.0",
    description:
      "Build, review, refactor, or architect ASP.NET Core web applications using current official guidance for .NET web development. Use when working on Blazor Web Apps, Razor Pages, MVC, Minimal APIs, controller-based Web APIs, SignalR, gRPC, middleware, dependency injection, configuration, authenticat…",
  },
  {
    id: "openai/chatgpt-apps",
    name: "chatgpt-apps",
    publisher: "openai",
    repo: "openai/skills",
    path: "skills/.curated/chatgpt-apps",
    license: "Apache-2.0",
    description:
      "Build, scaffold, refactor, and troubleshoot ChatGPT Apps SDK applications that combine an MCP server and widget UI. Use when Codex needs to design tools, register UI resources, wire the MCP Apps bridge or ChatGPT compatibility APIs, apply Apps SDK metadata or CSP or domain settings, or produce a…",
  },
  {
    id: "openai/cli-creator",
    name: "cli-creator",
    publisher: "openai",
    repo: "openai/skills",
    path: "skills/.curated/cli-creator",
    license: "Apache-2.0",
    description:
      "Build a composable CLI for Codex from API docs, an OpenAPI spec, existing curl examples, an SDK, a web app, an admin tool, or a local script. Use when the user wants Codex to create a command-line tool that can run from any repo, expose composable read/write commands, return stable JSON, manage a…",
  },
  {
    id: "openai/cloudflare-deploy",
    name: "cloudflare-deploy",
    publisher: "openai",
    repo: "openai/skills",
    path: "skills/.curated/cloudflare-deploy",
    license: "Apache-2.0",
    description:
      "Deploy applications and infrastructure to Cloudflare using Workers, Pages, and related platform services. Use when the user asks to deploy, host, publish, or set up a project on Cloudflare.",
  },
  {
    id: "openai/define-goal",
    name: "define-goal",
    publisher: "openai",
    repo: "openai/skills",
    path: "skills/.curated/define-goal",
    license: "Apache-2.0",
    description:
      "Help the user define a concrete, measurable goal before starting work, especially when they ask to use the goal tool, create a goal, set an objective, clarify success criteria, or turn a fuzzy intention into a quantitative outcome. Use this skill for goal creation and goal refinement only; it doe…",
  },
  {
    id: "openai/figma-code-connect-components",
    name: "figma-code-connect-components",
    publisher: "openai",
    repo: "openai/skills",
    path: "skills/.curated/figma-code-connect-components",
    license: "Figma Developer Terms",
    description:
      "Connect Figma components to code components with Code Connect (rewire's summary).",
    terms: "https://www.figma.com/legal/developer-terms/",
    beta: true,
  },
  {
    id: "openai/figma-create-design-system-rules",
    name: "figma-create-design-system-rules",
    publisher: "openai",
    repo: "openai/skills",
    path: "skills/.curated/figma-create-design-system-rules",
    license: "Figma Developer Terms",
    description: "Write design-system rules for agents from a Figma file (rewire's summary).",
    terms: "https://www.figma.com/legal/developer-terms/",
    beta: true,
  },
  {
    id: "openai/figma-create-new-file",
    name: "figma-create-new-file",
    publisher: "openai",
    repo: "openai/skills",
    path: "skills/.curated/figma-create-new-file",
    license: "Figma Developer Terms",
    description: "Create a new Figma file (rewire's summary).",
    terms: "https://www.figma.com/legal/developer-terms/",
    beta: true,
  },
  {
    id: "openai/figma-generate-design",
    name: "figma-generate-design",
    publisher: "openai",
    repo: "openai/skills",
    path: "skills/.curated/figma-generate-design",
    license: "Figma Developer Terms",
    description: "Create a design in Figma from a description or from code (rewire's summary).",
    terms: "https://www.figma.com/legal/developer-terms/",
    beta: true,
  },
  {
    id: "openai/figma-generate-library",
    name: "figma-generate-library",
    publisher: "openai",
    repo: "openai/skills",
    path: "skills/.curated/figma-generate-library",
    license: "Figma Developer Terms",
    description: "Build a component library in Figma (rewire's summary).",
    terms: "https://www.figma.com/legal/developer-terms/",
    beta: true,
  },
  {
    id: "openai/figma-implement-design",
    name: "figma-implement-design",
    publisher: "openai",
    repo: "openai/skills",
    path: "skills/.curated/figma-implement-design",
    license: "Figma Developer Terms",
    description: "Turn a Figma design into code that matches it (rewire's summary).",
    terms: "https://www.figma.com/legal/developer-terms/",
    beta: true,
  },
  {
    id: "openai/figma-use",
    name: "figma-use",
    publisher: "openai",
    repo: "openai/skills",
    path: "skills/.curated/figma-use",
    license: "Figma Developer Terms",
    description: "Read and change Figma files through the Figma plugin API (rewire's summary).",
    terms: "https://www.figma.com/legal/developer-terms/",
    beta: true,
  },
  {
    id: "openai/figma",
    name: "figma",
    publisher: "openai",
    repo: "openai/skills",
    path: "skills/.curated/figma",
    license: "Figma Developer Terms",
    description:
      "Work with Figma files and the Figma MCP server from an agent (rewire's summary; the skill's own text is under the Figma Developer Terms).",
    terms: "https://www.figma.com/legal/developer-terms/",
    beta: true,
  },
  {
    id: "openai/gh-address-comments",
    name: "gh-address-comments",
    publisher: "openai",
    repo: "openai/skills",
    path: "skills/.curated/gh-address-comments",
    license: "Apache-2.0",
    description:
      "Help address review/issue comments on the open GitHub PR for the current branch using gh CLI; verify gh auth first and prompt the user to authenticate if not logged in.",
  },
  {
    id: "openai/gh-fix-ci",
    name: "gh-fix-ci",
    publisher: "openai",
    repo: "openai/skills",
    path: "skills/.curated/gh-fix-ci",
    license: "Apache-2.0",
    description:
      "Use when a user asks to debug or fix failing GitHub PR checks that run in GitHub Actions; use `gh` to inspect checks and logs, summarize failure context, draft a fix plan, and implement only after explicit approval. Treat external providers (for example Buildkite) as out of scope and report only…",
  },
  {
    id: "openai/hatch-pet",
    name: "hatch-pet",
    publisher: "openai",
    repo: "openai/skills",
    path: "skills/.curated/hatch-pet",
    license: "Apache-2.0",
    description:
      "Create, repair, validate, visually QA, and package Codex-compatible animated pets and pet spritesheets from character art, generated images, company or prospect brand cues, or visual references. Use when a user wants a lightweight-worker Codex pet workflow, a non-pixel custom pet style, a prospec…",
  },
  {
    id: "openai/jupyter-notebook",
    name: "jupyter-notebook",
    publisher: "openai",
    repo: "openai/skills",
    path: "skills/.curated/jupyter-notebook",
    license: "Apache-2.0",
    description:
      "Use when the user asks to create, scaffold, or edit Jupyter notebooks (`.ipynb`) for experiments, explorations, or tutorials; prefer the bundled templates and run the helper script `new_notebook.py` to generate a clean starting notebook.",
  },
  {
    id: "openai/linear",
    name: "linear",
    publisher: "openai",
    repo: "openai/skills",
    path: "skills/.curated/linear",
    license: "Apache-2.0",
    description:
      "Manage issues, projects & team workflows in Linear. Use when the user wants to read, create or updates tickets in Linear.",
  },
  {
    id: "openai/migrate-to-codex",
    name: "migrate-to-codex",
    publisher: "openai",
    repo: "openai/skills",
    path: "skills/.curated/migrate-to-codex",
    license: "Apache-2.0",
    description:
      "Migrate supported instruction files, skills, agents, and MCP config into Codex project and global files.",
  },
  {
    id: "openai/netlify-deploy",
    name: "netlify-deploy",
    publisher: "openai",
    repo: "openai/skills",
    path: "skills/.curated/netlify-deploy",
    license: "Apache-2.0",
    description:
      "Deploy web projects to Netlify using the Netlify CLI (`npx netlify`). Use when the user asks to deploy, host, publish, or link a site/repo on Netlify, including preview and production deploys.",
  },
  {
    id: "openai/notion-knowledge-capture",
    name: "notion-knowledge-capture",
    publisher: "openai",
    repo: "openai/skills",
    path: "skills/.curated/notion-knowledge-capture",
    license: "MIT",
    description:
      "Capture conversations and decisions into structured Notion pages; use when turning chats/notes into wiki entries, how-tos, decisions, or FAQs with proper linking.",
  },
  {
    id: "openai/notion-meeting-intelligence",
    name: "notion-meeting-intelligence",
    publisher: "openai",
    repo: "openai/skills",
    path: "skills/.curated/notion-meeting-intelligence",
    license: "MIT",
    description:
      "Prepare meeting materials with Notion context and Codex research; use when gathering context, drafting agendas/pre-reads, and tailoring materials to attendees.",
  },
  {
    id: "openai/notion-research-documentation",
    name: "notion-research-documentation",
    publisher: "openai",
    repo: "openai/skills",
    path: "skills/.curated/notion-research-documentation",
    license: "MIT",
    description:
      "Research across Notion and synthesize into structured documentation; use when gathering info from multiple Notion sources to produce briefs, comparisons, or reports with citations.",
  },
  {
    id: "openai/notion-spec-to-implementation",
    name: "notion-spec-to-implementation",
    publisher: "openai",
    repo: "openai/skills",
    path: "skills/.curated/notion-spec-to-implementation",
    license: "MIT",
    description:
      "Turn Notion specs into implementation plans, tasks, and progress tracking; use when implementing PRDs/feature specs and creating Notion plans + tasks from them.",
  },
  {
    id: "openai/pdf",
    name: "pdf",
    publisher: "openai",
    repo: "openai/skills",
    path: "skills/.curated/pdf",
    license: "Apache-2.0",
    description:
      "Use when tasks involve reading, creating, or reviewing PDF files where rendering and layout matter; prefer visual checks by rendering pages (Poppler) and use Python tools such as `reportlab`, `pdfplumber`, and `pypdf` for generation and extraction.",
  },
  {
    id: "openai/playwright-interactive",
    name: "playwright-interactive",
    publisher: "openai",
    repo: "openai/skills",
    path: "skills/.curated/playwright-interactive",
    license: "Apache-2.0",
    description:
      "Persistent browser and Electron interaction through `js_repl` for fast iterative UI debugging.",
  },
  {
    id: "openai/playwright",
    name: "playwright",
    publisher: "openai",
    repo: "openai/skills",
    path: "skills/.curated/playwright",
    license: "Apache-2.0",
    description:
      "Use when the task requires automating a real browser from the terminal (navigation, form filling, snapshots, screenshots, data extraction, UI-flow debugging) via `playwright-cli` or the bundled wrapper script.",
  },
  {
    id: "openai/render-deploy",
    name: "render-deploy",
    publisher: "openai",
    repo: "openai/skills",
    path: "skills/.curated/render-deploy",
    license: "Apache-2.0",
    description:
      "Deploy applications to Render by analyzing codebases, generating render.yaml Blueprints, and providing Dashboard deeplinks. Use when the user wants to deploy, host, publish, or set up their application on Render's cloud platform.",
  },
  {
    id: "openai/screenshot",
    name: "screenshot",
    publisher: "openai",
    repo: "openai/skills",
    path: "skills/.curated/screenshot",
    license: "Apache-2.0",
    description:
      "Use when the user explicitly asks for a desktop or system screenshot (full screen, specific app or window, or a pixel region), or when tool-specific capture capabilities are unavailable and an OS-level capture is needed.",
  },
  {
    id: "openai/security-best-practices",
    name: "security-best-practices",
    publisher: "openai",
    repo: "openai/skills",
    path: "skills/.curated/security-best-practices",
    license: "Apache-2.0",
    description:
      "Perform language and framework specific security best-practice reviews and suggest improvements. Trigger only when the user explicitly requests security best practices guidance, a security review/report, or secure-by-default coding help. Trigger only for supported languages (python, javascript/ty…",
  },
  {
    id: "openai/security-ownership-map",
    name: "security-ownership-map",
    publisher: "openai",
    repo: "openai/skills",
    path: "skills/.curated/security-ownership-map",
    license: "Apache-2.0",
    description:
      "Analyze git repositories to build a security ownership topology (people-to-file), compute bus factor and sensitive-code ownership, and export CSV/JSON for graph databases and visualization. Trigger only when the user explicitly wants a security-oriented ownership or bus-factor analysis grounded i…",
  },
  {
    id: "openai/security-threat-model",
    name: "security-threat-model",
    publisher: "openai",
    repo: "openai/skills",
    path: "skills/.curated/security-threat-model",
    license: "Apache-2.0",
    description:
      "Repository-grounded threat modeling that enumerates trust boundaries, assets, attacker capabilities, abuse paths, and mitigations, and writes a concise Markdown threat model. Trigger only when the user explicitly asks to threat model a codebase or path, enumerate threats/abuse paths, or perform A…",
  },
  {
    id: "openai/sentry",
    name: "sentry",
    publisher: "openai",
    repo: "openai/skills",
    path: "skills/.curated/sentry",
    license: "Apache-2.0",
    description:
      "Use when the user asks to inspect Sentry issues or events, summarize recent production errors, or pull basic Sentry health data via the Sentry CLI; perform read-only queries using the `sentry` command.",
  },
  {
    id: "openai/speech",
    name: "speech",
    publisher: "openai",
    repo: "openai/skills",
    path: "skills/.curated/speech",
    license: "Apache-2.0",
    description:
      "Use when the user asks for text-to-speech narration or voiceover, accessibility reads, audio prompts, or batch speech generation via the OpenAI Audio API; run the bundled CLI (`scripts/text_to_speech.py`) with built-in voices and require `OPENAI_API_KEY` for live calls. Custom voice creation is o…",
  },
  {
    id: "openai/transcribe",
    name: "transcribe",
    publisher: "openai",
    repo: "openai/skills",
    path: "skills/.curated/transcribe",
    license: "Apache-2.0",
    description:
      "Transcribe audio files to text with optional diarization and known-speaker hints. Use when a user asks to transcribe speech from audio/video, extract text from recordings, or label speakers in interviews or meetings.",
  },
  {
    id: "openai/vercel-deploy",
    name: "vercel-deploy",
    publisher: "openai",
    repo: "openai/skills",
    path: "skills/.curated/vercel-deploy",
    license: "MIT",
    description:
      'Deploy applications and websites to Vercel. Use when the user requests deployment actions like "deploy my app", "deploy and give me the link", "push this live", or "create a preview deployment".',
  },
  {
    id: "openai/winui-app",
    name: "winui-app",
    publisher: "openai",
    repo: "openai/skills",
    path: "skills/.curated/winui-app",
    license: "Apache-2.0",
    description:
      "Bootstrap, develop, and design modern WinUI 3 desktop applications with C# and the Windows App SDK using official Microsoft guidance, WinUI Gallery patterns, Windows App SDK samples, and CommunityToolkit components. Use when creating a brand new app, preparing a machine for WinUI, reviewing, refa…",
  },
  {
    id: "openai/yeet",
    name: "yeet",
    publisher: "openai",
    repo: "openai/skills",
    path: "skills/.curated/yeet",
    license: "Apache-2.0",
    description:
      "Use only when the user explicitly asks to stage, commit, push, and open a GitHub pull request in one flow using the GitHub CLI (`gh`).",
  },
];
