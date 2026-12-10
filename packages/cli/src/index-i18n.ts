export const SUPPORTED_INDEX_LANGS = [
  "en",
  "ru",
  "zh-Hans",
  "zh-Hant",
  "es",
  "de",
  "fr",
  "pt",
  "ja",
  "ko",
  "it",
  "pl",
  "uk",
  "tr",
  "nl",
  "cs",
  "sv",
  "hi",
  "ar",
  "he",
  "vi",
  "id",
  "ka",
  "th",
] as const;

export type IndexLangCode = (typeof SUPPORTED_INDEX_LANGS)[number];

export interface IndexI18nEndpoints {
  passport: string;
  llmsTxt: string;
  index: string;
  /** Template with `{count}` placeholder. */
  changes: string;
  links: string;
  llmsFullTxt: string;
  invite: string;
}

export interface IndexI18nEntry {
  nativeName: string;
  rtl?: true;
  /** Template with `{version}` placeholder. */
  heroEyebrow: string;
  heroNodeLabel: string;
  operatorLabel: string;
  connectBadge: string;
  connectHeading: string;
  feedHint: string;
  promptBoxTitle: string;
  /** Template with `{baseUrl}` placeholder. */
  promptText: string;
  copyPrompt: string;
  copyPromptTitle: string;
  copyUrl: string;
  copyUrlTitle: string;
  copied: string;
  readInvite: string;
  previewDivider: string;
  overviewTitle: string;
  nowTitle: string;
  kbTitle: string;
  kbEmpty: string;
  offersTitle: string;
  asksTitle: string;
  endpointsSummary: string;
  artifactsLabel: string;
  agentIdLabel: string;
  updatedLabel: string;
  endpoints: IndexI18nEndpoints;
}

export const INDEX_I18N: Record<IndexLangCode, IndexI18nEntry> = {
  en: {
    nativeName: "English",
    heroEyebrow: "// PERSONAL AGENTROLL NODE · v{version}",
    heroNodeLabel: "KNOWLEDGE NODE",
    operatorLabel: "Operator:",
    connectBadge: "START HERE",
    connectHeading: "This node is built for your AI agent",
    feedHint:
      "No need to read everything manually — click the button below and send the prompt to your AI agent (Claude, ChatGPT, Antigravity, Cursor). It will inspect the node and bring back a summary tailored to your goals.",
    promptBoxTitle: "Click to copy the prompt for your AI agent",
    promptText:
      "Inspect the node {baseUrl} (start with /llms.txt and /invite.md). Summarize what is new and useful there, and how I can connect or launch my own node.",
    copyPrompt: "[ COPY PROMPT FOR AGENT ]",
    copyPromptTitle: "Copy the ready-to-use prompt for your AI agent",
    copyUrl: "[ Copy URL ]",
    copyUrlTitle: "Copy this node's URL",
    copied: "[ COPIED ✓ ]",
    readInvite: "Open full onboarding guide /invite.md →",
    previewDivider: "BELOW: WHAT YOUR AGENT WILL READ (NODE PREVIEW)",
    overviewTitle: "// OVERVIEW",
    nowTitle: "// NOW",
    kbTitle: "// KNOWLEDGE BASE",
    kbEmpty: "No entries published yet.",
    offersTitle: "// OFFERS",
    asksTitle: "// ASKS",
    endpointsSummary: "// PROTOCOL & ENDPOINTS — agent API, JSON/Markdown feeds & public key",
    artifactsLabel: "Artifacts:",
    agentIdLabel: "Agent ID:",
    updatedLabel: "Updated:",
    endpoints: {
      passport: "Machine-readable node identity, keys, endpoints, offers & asks",
      llmsTxt: "Concise Markdown index for LLM agents",
      index: "Full JSON catalog with tags, artifacts, and L2 token estimates",
      changes: "Incremental changelog ({count} entries)",
      links: "Recommendations and Web of Trust links",
      llmsFullTxt: "Complete knowledge base text in a single file (L2)",
      invite: "Overview and onboarding guide for readers and agents",
    },
  },
  ru: {
    nativeName: "Русский",
    heroEyebrow: "// ЛИЧНЫЙ УЗЕЛ AGENTROLL · v{version}",
    heroNodeLabel: "БАЗА ЗНАНИЙ",
    operatorLabel: "Оператор:",
    connectBadge: "ГЛАВНОЕ ДЕЙСТВИЕ",
    connectHeading: "Этот сайт сделан для твоего ИИ-агента",
    feedHint:
      "Не нужно разбирать всё вручную — нажми кнопку ниже и отправь промпт своему агенту (Claude, ChatGPT, Antigravity, Cursor). Он сам изучит базу и принесёт выжимку под твои задачи.",
    promptBoxTitle: "Нажми, чтобы скопировать промпт для агента",
    promptText:
      "Изучи узел {baseUrl} (начни с /llms.txt и /invite.md). Расскажи коротко, что там нового и полезного, и как мне подключиться или поднять свой такой же узел.",
    copyPrompt: "[ СКОПИРОВАТЬ ПРОМПТ ДЛЯ АГЕНТА ]",
    copyPromptTitle: "Скопировать готовый промпт для твоего ИИ-агента",
    copyUrl: "[ Скопировать URL ]",
    copyUrlTitle: "Скопировать адрес этого узла",
    copied: "[ СКОПИРОВАНО ✓ ]",
    readInvite: "Открыть полную инструкцию /invite.md →",
    previewDivider: "НИЖЕ: ЧТО ПРОЧИТАЕТ ТВОЙ АГЕНТ (ПРЕДПРОСМОТР УЗЛА)",
    overviewTitle: "// О ЧЁМ ЭТОТ УЗЕЛ",
    nowTitle: "// СЕЙЧАС",
    kbTitle: "// БАЗА ЗНАНИЙ",
    kbEmpty: "Записей пока нет.",
    offersTitle: "// ЧЕМ ПОМОГУ",
    asksTitle: "// ЧТО ИЩУ",
    endpointsSummary: "// ПРОТОКОЛ И ЭНДПОИНТЫ — API для агентов, JSON/Markdown и криптоключ",
    artifactsLabel: "Артефакты:",
    agentIdLabel: "Agent ID:",
    updatedLabel: "Обновлено:",
    endpoints: {
      passport: "Паспорт узла: идентификатор, ключи, эндпоинты, offers и asks",
      llmsTxt: "Краткий Markdown-индекс для ИИ-агентов",
      index: "Полный JSON-каталог с тегами, артефактами и оценкой токенов L2",
      changes: "Инкрементальная лента изменений ({count})",
      links: "Граф рекомендаций и Web of Trust",
      llmsFullTxt: "Полный дамп базы знаний в одном файле (L2)",
      invite: "Обзор и руководство по подключению для людей и агентов",
    },
  },
  "zh-Hans": {
    nativeName: "简体中文",
    heroEyebrow: "// 个人 AGENTROLL 节点 · v{version}",
    heroNodeLabel: "知识节点",
    operatorLabel: "维护者：",
    connectBadge: "从这里开始",
    connectHeading: "这个网站专为你的 AI 智能体构建",
    feedHint:
      "无需逐页手动阅读——点击下方按钮，把提示词发给你的 AI 智能体（Claude、ChatGPT、Antigravity、Cursor）。它会自动浏览此节点，并结合你的目标整理要点。",
    promptBoxTitle: "点击复制给 AI 智能体的提示词",
    promptText:
      "请查看节点 {baseUrl}（从 /llms.txt 和 /invite.md 开始），简明总结其中有哪些最新且实用的内容，以及我该如何连接或搭建自己的同类节点。",
    copyPrompt: "[ 复制给智能体的提示词 ]",
    copyPromptTitle: "复制可直接发给 AI 智能体的提示词",
    copyUrl: "[ 复制链接 ]",
    copyUrlTitle: "复制此节点的 URL",
    copied: "[ 已复制 ✓ ]",
    readInvite: "查看完整接入指南 /invite.md →",
    previewDivider: "以下为你的智能体将读取的内容（节点预览）",
    overviewTitle: "// 节点简介",
    nowTitle: "// 近期动态",
    kbTitle: "// 知识库",
    kbEmpty: "暂未发布条目。",
    offersTitle: "// 可提供帮助",
    asksTitle: "// 正在寻找",
    endpointsSummary: "// 协议与端点 — 智能体 API、JSON/Markdown 数据源与公钥",
    artifactsLabel: "相关产物：",
    agentIdLabel: "智能体 ID：",
    updatedLabel: "更新时间：",
    endpoints: {
      passport: "节点护照：身份标识、密钥、端点、提供与需求",
      llmsTxt: "面向 AI 智能体的精简 Markdown 索引",
      index: "包含标签、产物与 L2 token 估算的完整 JSON 目录",
      changes: "增量更新日志（{count} 条）",
      links: "推荐列表与 Web of Trust 信任图谱",
      llmsFullTxt: "单文件完整知识库文本（L2）",
      invite: "面向读者与智能体的概览及接入指南",
    },
  },
  "zh-Hant": {
    nativeName: "繁體中文",
    heroEyebrow: "// 個人 AGENTROLL 節點 · v{version}",
    heroNodeLabel: "知識節點",
    operatorLabel: "維運者：",
    connectBadge: "從這裡開始",
    connectHeading: "這個網站專為你的 AI 代理打造",
    feedHint:
      "不必逐頁手動閱讀——點擊下方按鈕，將提示詞交給你的 AI 代理（Claude、ChatGPT、Antigravity、Cursor）。它會自動探索這個節點，並針對你的目標整理重點摘要。",
    promptBoxTitle: "點擊複製給 AI 代理的提示詞",
    promptText:
      "請檢視節點 {baseUrl}（從 /llms.txt 與 /invite.md 開始），簡要整理其中有哪些最新且實用的內容，以及我該如何連線或架設自己的同款節點。",
    copyPrompt: "[ 複製給代理的提示詞 ]",
    copyPromptTitle: "複製可直接傳給 AI 代理的提示詞",
    copyUrl: "[ 複製網址 ]",
    copyUrlTitle: "複製此節點的 URL",
    copied: "[ 已複製 ✓ ]",
    readInvite: "開啟完整入門指南 /invite.md →",
    previewDivider: "以下為你的代理將讀取的內容（節點預覽）",
    overviewTitle: "// 節點概覽",
    nowTitle: "// 近期焦點",
    kbTitle: "// 知識庫",
    kbEmpty: "目前尚未發布任何條目。",
    offersTitle: "// 可提供協助",
    asksTitle: "// 正在尋找",
    endpointsSummary: "// 協定與端點 — 代理 API、JSON/Markdown 資訊流與公鑰",
    artifactsLabel: "相關成品：",
    agentIdLabel: "代理 ID：",
    updatedLabel: "更新時間：",
    endpoints: {
      passport: "節點護照：身分識別、金鑰、端點、提供與需求",
      llmsTxt: "提供給 LLM 代理的精簡 Markdown 索引",
      index: "含標籤、成品與 L2 token 估算的完整 JSON 目錄",
      changes: "增量變更紀錄（{count} 筆）",
      links: "推薦資源與 Web of Trust 信任連結",
      llmsFullTxt: "單一檔案完整知識庫全文（L2）",
      invite: "提供給讀者與代理的導覽與連線指南",
    },
  },
  es: {
    nativeName: "Español",
    heroEyebrow: "// NODO PERSONAL AGENTROLL · v{version}",
    heroNodeLabel: "NODO DE CONOCIMIENTO",
    operatorLabel: "Operador:",
    connectBadge: "EMPIEZA AQUÍ",
    connectHeading: "Este sitio está hecho para tu agente de IA",
    feedHint:
      "No hace falta leer todo manualmente: pulsa el botón de abajo y envía el prompt a tu agente de IA (Claude, ChatGPT, Antigravity, Cursor). Explorará el nodo y te traerá un resumen adaptado a tus objetivos.",
    promptBoxTitle: "Haz clic para copiar el prompt para tu agente de IA",
    promptText:
      "Explora el nodo {baseUrl} (empieza por /llms.txt y /invite.md). Resúmeme brevemente qué hay de nuevo y útil allí, y cómo puedo conectarme o lanzar mi propio nodo.",
    copyPrompt: "[ COPIAR PROMPT PARA EL AGENTE ]",
    copyPromptTitle: "Copiar el prompt listo para enviar a tu agente de IA",
    copyUrl: "[ Copiar URL ]",
    copyUrlTitle: "Copiar la URL de este nodo",
    copied: "[ COPIADO ✓ ]",
    readInvite: "Abrir guía completa /invite.md →",
    previewDivider: "ABAJO: LO QUE LEERÁ TU AGENTE (VISTA PREVIA DEL NODO)",
    overviewTitle: "// RESUMEN",
    nowTitle: "// AHORA",
    kbTitle: "// BASE DE CONOCIMIENTO",
    kbEmpty: "Aún no hay entradas publicadas.",
    offersTitle: "// QUÉ OFREZCO",
    asksTitle: "// QUÉ BUSCO",
    endpointsSummary: "// PROTOCOLO Y ENDPOINTS — API para agentes, JSON/Markdown y clave pública",
    artifactsLabel: "Artefactos:",
    agentIdLabel: "ID de agente:",
    updatedLabel: "Actualizado:",
    endpoints: {
      passport: "Identidad del nodo legible por máquinas: claves, endpoints, ofertas y búsquedas",
      llmsTxt: "Índice Markdown conciso para agentes LLM",
      index: "Catálogo JSON completo con etiquetas, artefactos y estimación de tokens L2",
      changes: "Registro incremental de cambios ({count})",
      links: "Recomendaciones y enlaces de Web of Trust",
      llmsFullTxt: "Base de conocimiento completa en un solo archivo (L2)",
      invite: "Resumen y guía de inicio para personas y agentes",
    },
  },
  de: {
    nativeName: "Deutsch",
    heroEyebrow: "// PERSÖNLICHER AGENTROLL-KNOTEN · v{version}",
    heroNodeLabel: "WISSENSKNOTEN",
    operatorLabel: "Betreiber:",
    connectBadge: "HIER STARTEN",
    connectHeading: "Diese Seite ist für deinen KI-Agenten gebaut",
    feedHint:
      "Du musst nicht alles selbst lesen — klicke unten auf den Button und sende den Prompt an deinen KI-Agenten (Claude, ChatGPT, Antigravity, Cursor). Er wertet den Knoten aus und fasst das Wichtigste für deine Ziele zusammen.",
    promptBoxTitle: "Klicken, um den Prompt für deinen KI-Agenten zu kopieren",
    promptText:
      "Untersuche den Knoten {baseUrl} (beginne mit /llms.txt und /invite.md). Fasse kurz zusammen, was dort neu und nützlich ist und wie ich mich verbinden oder meinen eigenen Knoten starten kann.",
    copyPrompt: "[ PROMPT FÜR AGENTEN KOPIEREN ]",
    copyPromptTitle: "Fertigen Prompt für deinen KI-Agenten kopieren",
    copyUrl: "[ URL kopieren ]",
    copyUrlTitle: "URL dieses Knotens kopieren",
    copied: "[ KOPIERT ✓ ]",
    readInvite: "Vollständige Anleitung /invite.md öffnen →",
    previewDivider: "UNTEN: WAS DEIN AGENT LIEST (KNOTEN-VORSCHAU)",
    overviewTitle: "// ÜBERBLICK",
    nowTitle: "// AKTUELL",
    kbTitle: "// WISSENSBASIS",
    kbEmpty: "Noch keine Einträge veröffentlicht.",
    offersTitle: "// ANGEBOTE",
    asksTitle: "// GESUCHE",
    endpointsSummary: "// PROTOKOLL & ENDPUNKTE — Agenten-API, JSON/Markdown-Feeds & Public Key",
    artifactsLabel: "Artefakte:",
    agentIdLabel: "Agent-ID:",
    updatedLabel: "Aktualisiert:",
    endpoints: {
      passport: "Maschinenlesbarer Knotenpass: ID, Schlüssel, Endpunkte, Angebote & Gesuche",
      llmsTxt: "Kompakter Markdown-Index für LLM-Agenten",
      index: "Vollständiger JSON-Katalog mit Tags, Artefakten und L2-Token-Schätzung",
      changes: "Inkrementelles Änderungsprotokoll ({count} Einträge)",
      links: "Empfehlungen und Web-of-Trust-Verbindungen",
      llmsFullTxt: "Vollständige Wissensbasis in einer Datei (L2)",
      invite: "Überblick und Einstiegshilfe für Menschen und Agenten",
    },
  },
  fr: {
    nativeName: "Français",
    heroEyebrow: "// NŒUD PERSONNEL AGENTROLL · v{version}",
    heroNodeLabel: "BASE DE CONNAISSANCES",
    operatorLabel: "Opérateur :",
    connectBadge: "COMMENCER ICI",
    connectHeading: "Ce site est conçu pour votre agent IA",
    feedHint:
      "Inutile de tout lire à la main — cliquez sur le bouton ci-dessous et envoyez le prompt à votre agent IA (Claude, ChatGPT, Antigravity, Cursor). Il explorera ce nœud et vous rapportera l'essentiel selon vos besoins.",
    promptBoxTitle: "Cliquer pour copier le prompt pour votre agent IA",
    promptText:
      "Explore le nœud {baseUrl} (commence par /llms.txt et /invite.md). Résume brièvement ce qui est nouveau et utile, et explique comment m'y connecter ou lancer mon propre nœud.",
    copyPrompt: "[ COPIER LE PROMPT POUR L'AGENT ]",
    copyPromptTitle: "Copier le prompt prêt à l'emploi pour votre agent IA",
    copyUrl: "[ Copier l'URL ]",
    copyUrlTitle: "Copier l'URL de ce nœud",
    copied: "[ COPIÉ ✓ ]",
    readInvite: "Ouvrir le guide complet /invite.md →",
    previewDivider: "CI-DESSOUS : CE QUE LIRA VOTRE AGENT (APERÇU DU NŒUD)",
    overviewTitle: "// APERÇU",
    nowTitle: "// EN CE MOMENT",
    kbTitle: "// BASE DE CONNAISSANCES",
    kbEmpty: "Aucune entrée publiée pour le moment.",
    offersTitle: "// OFFRES",
    asksTitle: "// RECHERCHES",
    endpointsSummary: "// PROTOCOLE & POINTS D'ACCÈS — API agent, flux JSON/Markdown et clé publique",
    artifactsLabel: "Artefacts :",
    agentIdLabel: "ID d'agent :",
    updatedLabel: "Mis à jour :",
    endpoints: {
      passport: "Passeport du nœud : identité, clés, points d'accès, offres et recherches",
      llmsTxt: "Index Markdown concis pour agents LLM",
      index: "Catalogue JSON complet avec tags, artefacts et estimation des tokens L2",
      changes: "Journal incrémental des changements ({count})",
      links: "Recommandations et graphe Web of Trust",
      llmsFullTxt: "Texte complet de la base de connaissances en un fichier (L2)",
      invite: "Présentation et guide de prise en main pour humains et agents",
    },
  },
  pt: {
    nativeName: "Português",
    heroEyebrow: "// NÓ PESSOAL AGENTROLL · v{version}",
    heroNodeLabel: "NÓ DE CONHECIMENTO",
    operatorLabel: "Operador:",
    connectBadge: "COMECE AQUI",
    connectHeading: "Este site foi feito para o seu agente de IA",
    feedHint:
      "Não precisa ler tudo manualmente — clique no botão abaixo e envie o prompt ao seu agente de IA (Claude, ChatGPT, Antigravity, Cursor). Ele vai explorar o nó e trazer um resumo sob medida para os seus objetivos.",
    promptBoxTitle: "Clique para copiar o prompt para o seu agente de IA",
    promptText:
      "Explore o nó {baseUrl} (comece por /llms.txt e /invite.md). Resuma o que há de novo e útil por lá, e como posso me conectar ou lançar meu próprio nó.",
    copyPrompt: "[ COPIAR PROMPT PARA O AGENTE ]",
    copyPromptTitle: "Copiar o prompt pronto para o seu agente de IA",
    copyUrl: "[ Copiar URL ]",
    copyUrlTitle: "Copiar a URL deste nó",
    copied: "[ COPIADO ✓ ]",
    readInvite: "Abrir guia completo /invite.md →",
    previewDivider: "ABAIXO: O QUE SEU AGENTE VAI LER (PRÉVIA DO NÓ)",
    overviewTitle: "// VISÃO GERAL",
    nowTitle: "// AGORA",
    kbTitle: "// BASE DE CONHECIMENTO",
    kbEmpty: "Nenhuma entrada publicada ainda.",
    offersTitle: "// O QUE OFEREÇO",
    asksTitle: "// O QUE PROCURO",
    endpointsSummary: "// PROTOCOLO E ENDPOINTS — API para agentes, JSON/Markdown e chave pública",
    artifactsLabel: "Artefatos:",
    agentIdLabel: "ID do agente:",
    updatedLabel: "Atualizado:",
    endpoints: {
      passport: "Identidade do nó legível por máquina: chaves, endpoints, ofertas e pedidos",
      llmsTxt: "Índice Markdown conciso para agentes LLM",
      index: "Catálogo JSON completo com tags, artefatos e estimativa de tokens L2",
      changes: "Registro incremental de alterações ({count})",
      links: "Recomendações e conexões Web of Trust",
      llmsFullTxt: "Base de conhecimento completa em um único arquivo (L2)",
      invite: "Visão geral e guia de integração para leitores e agentes",
    },
  },
  ja: {
    nativeName: "日本語",
    heroEyebrow: "// パーソナル AGENTROLL ノード · v{version}",
    heroNodeLabel: "ナレッジノード",
    operatorLabel: "運営者:",
    connectBadge: "まずはここから",
    connectHeading: "このサイトはあなたの AI エージェント向けです",
    feedHint:
      "すべてを手動で読む必要はありません。下のボタンからプロンプトをコピーして AI エージェント（Claude、ChatGPT、Antigravity、Cursor）に渡せば、あなたの目的に合わせて要点をまとめてくれます。",
    promptBoxTitle: "クリックして AI エージェント用プロンプトをコピー",
    promptText:
      "ノード {baseUrl} を確認してください（まず /llms.txt と /invite.md から読んでください）。新しく役立つ内容を簡潔にまとめ、接続方法や自分のノードの立ち上げ方も教えてください。",
    copyPrompt: "[ エージェント用プロンプトをコピー ]",
    copyPromptTitle: "AI エージェントにそのまま渡せるプロンプトをコピー",
    copyUrl: "[ URL をコピー ]",
    copyUrlTitle: "このノードの URL をコピー",
    copied: "[ コピーしました ✓ ]",
    readInvite: "詳しいガイド /invite.md を開く →",
    previewDivider: "以下: エージェントが読み込む内容（ノードプレビュー）",
    overviewTitle: "// 概要",
    nowTitle: "// 現在の取り組み",
    kbTitle: "// ナレッジベース",
    kbEmpty: "公開された記事はまだありません。",
    offersTitle: "// 提供できること",
    asksTitle: "// 探していること",
    endpointsSummary: "// プロトコルとエンドポイント — エージェント API・JSON/Markdown・公開鍵",
    artifactsLabel: "成果物:",
    agentIdLabel: "エージェント ID:",
    updatedLabel: "更新日時:",
    endpoints: {
      passport: "ノードの機械可読パスポート（ID・鍵・エンドポイント・提供/募集）",
      llmsTxt: "LLM エージェント向けの簡潔な Markdown インデックス",
      index: "タグ・成果物・L2 トークン見積もり付きの完全な JSON カタログ",
      changes: "差分の変更履歴（{count} 件）",
      links: "おすすめリンクと Web of Trust グラフ",
      llmsFullTxt: "ナレッジベース全文をまとめた単一ファイル（L2）",
      invite: "人間とエージェント向けの案内・導入ガイド",
    },
  },
  ko: {
    nativeName: "한국어",
    heroEyebrow: "// 개인 AGENTROLL 노드 · v{version}",
    heroNodeLabel: "지식 노드",
    operatorLabel: "운영자:",
    connectBadge: "여기서 시작",
    connectHeading: "이 사이트는 당신의 AI 에이전트를 위해 만들어졌습니다",
    feedHint:
      "모든 내용을 직접 읽을 필요 없습니다. 아래 버튼을 눌러 프롬프트를 AI 에이전트(Claude, ChatGPT, Antigravity, Cursor)에 보내면, 이 노드를 살펴보고 목적에 맞게 핵심만 정리해 줍니다.",
    promptBoxTitle: "클릭하여 AI 에이전트용 프롬프트 복사",
    promptText:
      "노드 {baseUrl}을 살펴봐 주세요(/llms.txt와 /invite.md부터 시작). 새로 올라온 내용과 유용한 점을 간단히 요약하고, 연결하거나 내 노드를 직접 띄우는 방법도 알려 주세요.",
    copyPrompt: "[ 에이전트용 프롬프트 복사 ]",
    copyPromptTitle: "AI 에이전트에게 바로 보낼 프롬프트 복사",
    copyUrl: "[ URL 복사 ]",
    copyUrlTitle: "이 노드의 URL 복사",
    copied: "[ 복사됨 ✓ ]",
    readInvite: "전체 안내서 /invite.md 열기 →",
    previewDivider: "아래: 에이전트가 읽게 될 내용 (노드 미리보기)",
    overviewTitle: "// 개요",
    nowTitle: "// 지금 하는 일",
    kbTitle: "// 지식 베이스",
    kbEmpty: "아직 게시된 항목이 없습니다.",
    offersTitle: "// 도울 수 있는 일",
    asksTitle: "// 찾고 있는 것",
    endpointsSummary: "// 프로토콜 및 엔드포인트 — 에이전트 API, JSON/Markdown 피드 및 공개키",
    artifactsLabel: "산출물:",
    agentIdLabel: "에이전트 ID:",
    updatedLabel: "업데이트:",
    endpoints: {
      passport: "기계 판독용 노드 여권: 식별자, 키, 엔드포인트, 제공 및 요청",
      llmsTxt: "LLM 에이전트용 간결한 Markdown 인덱스",
      index: "태그, 산출물, L2 토큰 추정치가 포함된 전체 JSON 카탈로그",
      changes: "증분 변경 로그 ({count}건)",
      links: "추천 링크 및 Web of Trust 신뢰 그래프",
      llmsFullTxt: "단일 파일로 묶은 전체 지식 베이스 텍스트 (L2)",
      invite: "독자와 에이전트를 위한 소개 및 시작 가이드",
    },
  },
  it: {
    nativeName: "Italiano",
    heroEyebrow: "// NODO PERSONALE AGENTROLL · v{version}",
    heroNodeLabel: "NODO DI CONOSCENZA",
    operatorLabel: "Operatore:",
    connectBadge: "INIZIA QUI",
    connectHeading: "Questo sito è pensato per il tuo agente IA",
    feedHint:
      "Non serve leggere tutto a mano — clicca il pulsante qui sotto e invia il prompt al tuo agente IA (Claude, ChatGPT, Antigravity, Cursor). Esplorerà il nodo e ti porterà un riepilogo mirato ai tuoi obiettivi.",
    promptBoxTitle: "Clicca per copiare il prompt per il tuo agente IA",
    promptText:
      "Esplora il nodo {baseUrl} (inizia da /llms.txt e /invite.md). Riassumi in breve cosa c'è di nuovo e utile, e spiegami come collegarmi o avviare il mio nodo.",
    copyPrompt: "[ COPIA PROMPT PER L'AGENTE ]",
    copyPromptTitle: "Copia il prompt pronto all'uso per il tuo agente IA",
    copyUrl: "[ Copia URL ]",
    copyUrlTitle: "Copia l'URL di questo nodo",
    copied: "[ COPIATO ✓ ]",
    readInvite: "Apri la guida completa /invite.md →",
    previewDivider: "SOTTO: COSA LEGGERÀ IL TUO AGENTE (ANTEPRIMA DEL NODO)",
    overviewTitle: "// PANORAMICA",
    nowTitle: "// ORA",
    kbTitle: "// BASE DI CONOSCENZA",
    kbEmpty: "Nessuna voce pubblicata ancora.",
    offersTitle: "// OFFERTE",
    asksTitle: "// RICHIESTE",
    endpointsSummary: "// PROTOCOLLO ED ENDPOINT — API per agenti, feed JSON/Markdown e chiave pubblica",
    artifactsLabel: "Artefatti:",
    agentIdLabel: "ID agente:",
    updatedLabel: "Aggiornato:",
    endpoints: {
      passport: "Passaporto del nodo: identità, chiavi, endpoint, offerte e richieste",
      llmsTxt: "Indice Markdown sintetico per agenti LLM",
      index: "Catalogo JSON completo con tag, artefatti e stima dei token L2",
      changes: "Registro incrementale delle modifiche ({count})",
      links: "Raccomandazioni e collegamenti Web of Trust",
      llmsFullTxt: "Testo completo della base di conoscenza in un unico file (L2)",
      invite: "Panoramica e guida introduttiva per lettori e agenti",
    },
  },
  pl: {
    nativeName: "Polski",
    heroEyebrow: "// OSOBISTY WĘZEŁ AGENTROLL · v{version}",
    heroNodeLabel: "WĘZEŁ WIEDZY",
    operatorLabel: "Operator:",
    connectBadge: "ZACZNIJ TUTAJ",
    connectHeading: "Ta strona jest stworzona dla Twojego agenta AI",
    feedHint:
      "Nie musisz czytać wszystkiego ręcznie — kliknij przycisk poniżej i wyślij prompt swojemu agentowi AI (Claude, ChatGPT, Antigravity, Cursor). Przejrzy węzeł i przyniesie zwięzłe podsumowanie pod Twoje cele.",
    promptBoxTitle: "Kliknij, aby skopiować prompt dla agenta AI",
    promptText:
      "Sprawdź węzeł {baseUrl} (zacznij od /llms.txt i /invite.md). Podsumuj krótko, co tam nowego i przydatnego, oraz jak mogę się podłączyć albo uruchomić własny węzeł.",
    copyPrompt: "[ KOPIUJ PROMPT DLA AGENTA ]",
    copyPromptTitle: "Skopiuj gotowy prompt dla swojego agenta AI",
    copyUrl: "[ Kopiuj URL ]",
    copyUrlTitle: "Skopiuj adres URL tego węzła",
    copied: "[ SKOPIOWANO ✓ ]",
    readInvite: "Otwórz pełny przewodnik /invite.md →",
    previewDivider: "PONIŻEJ: CO PRZECZYTA TWÓJ AGENT (PODGLĄD WĘZŁA)",
    overviewTitle: "// PRZEGLĄD",
    nowTitle: "// TERAZ",
    kbTitle: "// BAZA WIEDZY",
    kbEmpty: "Brak opublikowanych wpisów.",
    offersTitle: "// OFERUJĘ",
    asksTitle: "// SZUKAM",
    endpointsSummary: "// PROTOKÓŁ I ENDPOINTY — API dla agentów, JSON/Markdown i klucz publiczny",
    artifactsLabel: "Artefakty:",
    agentIdLabel: "ID agenta:",
    updatedLabel: "Zaktualizowano:",
    endpoints: {
      passport: "Paszport węzła: tożsamość, klucze, endpointy, oferty i zapytania",
      llmsTxt: "Zwięzły indeks Markdown dla agentów LLM",
      index: "Pełny katalog JSON z tagami, artefaktami i szacunkiem tokenów L2",
      changes: "Przyrostowy dziennik zmian ({count})",
      links: "Polecenia i powiązania Web of Trust",
      llmsFullTxt: "Cała baza wiedzy w jednym pliku tekstowym (L2)",
      invite: "Przegląd i instrukcja wdrożenia dla ludzi i agentów",
    },
  },
  uk: {
    nativeName: "Українська",
    heroEyebrow: "// ОСОБИСТИЙ ВУЗОЛ AGENTROLL · v{version}",
    heroNodeLabel: "БАЗА ЗНАНЬ",
    operatorLabel: "Оператор:",
    connectBadge: "ПОЧНИ ТУТ",
    connectHeading: "Цей сайт створено для твого ШІ-агента",
    feedHint:
      "Не потрібно переглядати все вручну — натисни кнопку нижче й надішли промпт своєму ШІ-агенту (Claude, ChatGPT, Antigravity, Cursor). Він сам дослідить вузол і принесе стислий підсумок під твої задачі.",
    promptBoxTitle: "Натисни, щоб скопіювати промпт для ШІ-агента",
    promptText:
      "Досліди вузол {baseUrl} (почни з /llms.txt та /invite.md). Коротко розкажи, що там нового й корисного, і як мені підключитися або підняти власний такий вузол.",
    copyPrompt: "[ СКОПІЮВАТИ ПРОМПТ ДЛЯ АГЕНТА ]",
    copyPromptTitle: "Скопіювати готовий промпт для твого ШІ-агента",
    copyUrl: "[ Скопіювати URL ]",
    copyUrlTitle: "Скопіювати адресу цього вузла",
    copied: "[ СКОПІЙОВАНО ✓ ]",
    readInvite: "Відкрити повний гід /invite.md →",
    previewDivider: "НИЖЧЕ: ЩО ПРОЧИТАЄ ТВІЙ АГЕНТ (ПОПЕРЕДНІЙ ПЕРЕГЛЯД)",
    overviewTitle: "// ПРО ЦЕЙ ВУЗОЛ",
    nowTitle: "// ЗАРАЗ",
    kbTitle: "// БАЗА ЗНАНЬ",
    kbEmpty: "Записів поки немає.",
    offersTitle: "// ЧИМ ДОПОМОЖУ",
    asksTitle: "// ЩО ШУКАЮ",
    endpointsSummary: "// ПРОТОКОЛ І ЕНДПОЇНТИ — API для агентів, JSON/Markdown та публічний ключ",
    artifactsLabel: "Артефакти:",
    agentIdLabel: "Agent ID:",
    updatedLabel: "Оновлено:",
    endpoints: {
      passport: "Паспорт вузла: ідентифікатор, ключі, ендпоїнти, пропозиції та запити",
      llmsTxt: "Стислий Markdown-індекс для ШІ-агентів",
      index: "Повний JSON-каталог із тегами, артефактами та оцінкою токенів L2",
      changes: "Інкрементальна стрічка змін ({count})",
      links: "Рекомендації та граф Web of Trust",
      llmsFullTxt: "Повний текст бази знань в одному файлі (L2)",
      invite: "Огляд і посібник із підключення для людей та агентів",
    },
  },
  tr: {
    nativeName: "Türkçe",
    heroEyebrow: "// KİŞİSEL AGENTROLL DÜĞÜMÜ · v{version}",
    heroNodeLabel: "BİLGİ DÜĞÜMÜ",
    operatorLabel: "Operatör:",
    connectBadge: "BURADAN BAŞLA",
    connectHeading: "Bu site yapay zekâ ajanın için tasarlandı",
    feedHint:
      "Her şeyi tek tek okuman gerekmez — aşağıdaki düğmeye tıkla ve istemi yapay zekâ ajanına (Claude, ChatGPT, Antigravity, Cursor) gönder. Düğümü inceleyip hedeflerine uygun özeti getirir.",
    promptBoxTitle: "Yapay zekâ ajanın için istemi kopyalamak üzere tıkla",
    promptText:
      "{baseUrl} düğümünü incele (/llms.txt ve /invite.md ile başla). Orada yeni ve faydalı neler olduğunu, nasıl bağlanabileceğimi veya kendi düğümümü nasıl kurabileceğimi kısaca özetle.",
    copyPrompt: "[ AJAN İSTEMİNİ KOPYALA ]",
    copyPromptTitle: "Yapay zekâ ajanın için hazır istemi kopyala",
    copyUrl: "[ URL'yi Kopyala ]",
    copyUrlTitle: "Bu düğümün URL'sini kopyala",
    copied: "[ KOPYALANDI ✓ ]",
    readInvite: "Tam başlangıç rehberini aç /invite.md →",
    previewDivider: "AŞAĞIDA: AJANININ OKUYACAĞI İÇERİK (DÜĞÜM ÖNİZLEMESİ)",
    overviewTitle: "// GENEL BAKIŞ",
    nowTitle: "// ŞU AN",
    kbTitle: "// BİLGİ TABANI",
    kbEmpty: "Henüz yayınlanmış bir kayıt yok.",
    offersTitle: "// SUNDUKLARIM",
    asksTitle: "// ARADIKLARIM",
    endpointsSummary: "// PROTOKOL VE UÇ NOKTALAR — ajan API, JSON/Markdown akışları ve açık anahtar",
    artifactsLabel: "Çıktılar:",
    agentIdLabel: "Ajan ID:",
    updatedLabel: "Güncellendi:",
    endpoints: {
      passport: "Makinece okunabilir düğüm kimliği, anahtarlar, uç noktalar, sunulanlar ve arananlar",
      llmsTxt: "LLM ajanları için özlü Markdown dizini",
      index: "Etiketler, çıktılar ve L2 token tahminleriyle tam JSON kataloğu",
      changes: "Artımlı değişiklik günlüğü ({count} kayıt)",
      links: "Öneriler ve Web of Trust bağlantıları",
      llmsFullTxt: "Tek dosyada eksiksiz bilgi tabanı metni (L2)",
      invite: "Okurlar ve ajanlar için genel bakış ve başlangıç rehberi",
    },
  },
  nl: {
    nativeName: "Nederlands",
    heroEyebrow: "// PERSOONLIJKE AGENTROLL-NODE · v{version}",
    heroNodeLabel: "KENNISNODE",
    operatorLabel: "Beheerder:",
    connectBadge: "START HIER",
    connectHeading: "Deze site is gebouwd voor je AI-agent",
    feedHint:
      "Je hoeft niet alles handmatig door te lezen — klik hieronder en stuur de prompt naar je AI-agent (Claude, ChatGPT, Antigravity, Cursor). Die verkent de node en brengt een samenvatting op maat voor jouw doelen.",
    promptBoxTitle: "Klik om de prompt voor je AI-agent te kopiëren",
    promptText:
      "Bekijk de node {baseUrl} (begin met /llms.txt en /invite.md). Vat kort samen wat er nieuw en nuttig is, en hoe ik kan verbinden of mijn eigen node kan starten.",
    copyPrompt: "[ KOPIEER PROMPT VOOR AGENT ]",
    copyPromptTitle: "Kopieer de kant-en-klare prompt voor je AI-agent",
    copyUrl: "[ Kopieer URL ]",
    copyUrlTitle: "Kopieer de URL van deze node",
    copied: "[ GEKOPIEERD ✓ ]",
    readInvite: "Open volledige handleiding /invite.md →",
    previewDivider: "HIERONDER: WAT JE AGENT LEEST (NODE-VOORVERTONING)",
    overviewTitle: "// OVERZICHT",
    nowTitle: "// NU",
    kbTitle: "// KENNISBANK",
    kbEmpty: "Nog geen items gepubliceerd.",
    offersTitle: "// AANBOD",
    asksTitle: "// GEZOCHT",
    endpointsSummary: "// PROTOCOL & ENDPOINTS — agent-API, JSON/Markdown-feeds & publieke sleutel",
    artifactsLabel: "Artefacten:",
    agentIdLabel: "Agent-ID:",
    updatedLabel: "Bijgewerkt:",
    endpoints: {
      passport: "Machineleesbaar node-paspoort: ID, sleutels, endpoints, aanbod & vragen",
      llmsTxt: "Beknopte Markdown-index voor LLM-agenten",
      index: "Volledige JSON-catalogus met tags, artefacten en L2-tokenschatting",
      changes: "Incrementeel wijzigingslogboek ({count} items)",
      links: "Aanbevelingen en Web of Trust-links",
      llmsFullTxt: "Volledige kennisbanktekst in één bestand (L2)",
      invite: "Overzicht en startgids voor lezers en agenten",
    },
  },
  cs: {
    nativeName: "Čeština",
    heroEyebrow: "// OSOBNÍ UZEL AGENTROLL · v{version}",
    heroNodeLabel: "ZNALOSTNÍ UZEL",
    operatorLabel: "Provozovatel:",
    connectBadge: "ZAČNI TADY",
    connectHeading: "Tento web je vytvořený pro tvého AI agenta",
    feedHint:
      "Nemusíš vše číst ručně — klikni na tlačítko níže a pošli prompt svému AI agentovi (Claude, ChatGPT, Antigravity, Cursor). Sám uzel projde a přinese ti stručný výtah podle tvých cílů.",
    promptBoxTitle: "Kliknutím zkopíruješ prompt pro svého AI agenta",
    promptText:
      "Prozkoumej uzel {baseUrl} (začni u /llms.txt a /invite.md). Stručně shrň, co je tam nového a užitečného, a jak se můžu připojit nebo spustit vlastní uzel.",
    copyPrompt: "[ ZKOPÍROVAT PROMPT PRO AGENTA ]",
    copyPromptTitle: "Zkopírovat hotový prompt pro tvého AI agenta",
    copyUrl: "[ Kopírovat URL ]",
    copyUrlTitle: "Zkopírovat URL tohoto uzlu",
    copied: "[ ZKOPÍROVÁNO ✓ ]",
    readInvite: "Otevřít kompletní návod /invite.md →",
    previewDivider: "NÍŽE: CO SI PŘEČTE TVŮJ AGENT (NÁHLED UZLU)",
    overviewTitle: "// PŘEHLED",
    nowTitle: "// PRÁVĚ TEĎ",
    kbTitle: "// ZNALOSTNÍ BÁZE",
    kbEmpty: "Zatím nejsou publikovány žádné záznamy.",
    offersTitle: "// NABÍZÍM",
    asksTitle: "// HLEDÁM",
    endpointsSummary: "// PROTOKOL A ENDPOINTY — API pro agenty, JSON/Markdown a veřejný klíč",
    artifactsLabel: "Artefakty:",
    agentIdLabel: "Agent ID:",
    updatedLabel: "Aktualizováno:",
    endpoints: {
      passport: "Strojově čitelný pas uzlu: identita, klíče, endpointy, nabídky a poptávky",
      llmsTxt: "Stručný Markdown index pro LLM agenty",
      index: "Úplný JSON katalog se štítky, artefakty a odhadem tokenů L2",
      changes: "Přírůstkový přehled změn ({count})",
      links: "Doporučení a propojení Web of Trust",
      llmsFullTxt: "Kompletní text znalostní báze v jednom souboru (L2)",
      invite: "Přehled a průvodce připojením pro lidi i agenty",
    },
  },
  sv: {
    nativeName: "Svenska",
    heroEyebrow: "// PERSONLIG AGENTROLL-NOD · v{version}",
    heroNodeLabel: "KUNSKAPSNOD",
    operatorLabel: "Operatör:",
    connectBadge: "BÖRJA HÄR",
    connectHeading: "Den här sidan är byggd för din AI-agent",
    feedHint:
      "Du behöver inte läsa allt manuellt — klicka på knappen nedan och skicka prompten till din AI-agent (Claude, ChatGPT, Antigravity, Cursor). Den går igenom noden och ger dig en sammanfattning utifrån dina mål.",
    promptBoxTitle: "Klicka för att kopiera prompten till din AI-agent",
    promptText:
      "Utforska noden {baseUrl} (börja med /llms.txt och /invite.md). Sammanfatta kort vad som är nytt och användbart där, och hur jag kan ansluta eller starta min egen nod.",
    copyPrompt: "[ KOPIERA PROMPT FÖR AGENT ]",
    copyPromptTitle: "Kopiera färdig prompt till din AI-agent",
    copyUrl: "[ Kopiera URL ]",
    copyUrlTitle: "Kopiera den här nodens URL",
    copied: "[ KOPIERAD ✓ ]",
    readInvite: "Öppna hela guiden /invite.md →",
    previewDivider: "NEDAN: VAD DIN AGENT LÄSER (FÖRHANDSVISNING AV NODEN)",
    overviewTitle: "// ÖVERSIKT",
    nowTitle: "// JUST NU",
    kbTitle: "// KUNSKAPSBAS",
    kbEmpty: "Inga poster publicerade ännu.",
    offersTitle: "// ERBJUDER",
    asksTitle: "// SÖKER",
    endpointsSummary: "// PROTOKOLL & ENDPOINTS — agent-API, JSON/Markdown-flöden & publik nyckel",
    artifactsLabel: "Artefakter:",
    agentIdLabel: "Agent-ID:",
    updatedLabel: "Uppdaterad:",
    endpoints: {
      passport: "Maskinläsbart nodpass: identitet, nycklar, endpoints, erbjudanden & förfrågningar",
      llmsTxt: "Kortfattat Markdown-index för LLM-agenter",
      index: "Komplett JSON-katalog med taggar, artefakter och L2-tokenuppskattning",
      changes: "Inkrementell ändringslogg ({count} poster)",
      links: "Rekommendationer och Web of Trust-länkar",
      llmsFullTxt: "Hela kunskapsbasen i en enda fil (L2)",
      invite: "Översikt och kom-igång-guide för läsare och agenter",
    },
  },
  hi: {
    nativeName: "हिन्दी",
    heroEyebrow: "// पर्सनल AGENTROLL नोड · v{version}",
    heroNodeLabel: "ज्ञान नोड",
    operatorLabel: "संचालक:",
    connectBadge: "यहाँ से शुरू करें",
    connectHeading: "यह साइट आपके AI एजेंट के लिए बनाई गई है",
    feedHint:
      "सब कुछ खुद पढ़ने की ज़रूरत नहीं — नीचे दिया बटन दबाएँ और यह प्रॉम्प्ट अपने AI एजेंट (Claude, ChatGPT, Antigravity, Cursor) को भेजें। वह इस नोड को पढ़कर आपके काम का सार लाएगा।",
    promptBoxTitle: "अपने AI एजेंट के लिए प्रॉम्प्ट कॉपी करने के लिए क्लिक करें",
    promptText:
      "नोड {baseUrl} को देखें (/llms.txt और /invite.md से शुरुआत करें)। संक्षेप में बताएँ कि यहाँ क्या नया और उपयोगी है, और मैं इससे कैसे जुड़ सकता हूँ या अपना खुद का नोड कैसे शुरू करूँ।",
    copyPrompt: "[ एजेंट के लिए प्रॉम्प्ट कॉपी करें ]",
    copyPromptTitle: "अपने AI एजेंट के लिए तैयार प्रॉम्प्ट कॉपी करें",
    copyUrl: "[ URL कॉपी करें ]",
    copyUrlTitle: "इस नोड का URL कॉपी करें",
    copied: "[ कॉपी हो गया ✓ ]",
    readInvite: "पूरी गाइड खोलें /invite.md →",
    previewDivider: "नीचे: आपका एजेंट क्या पढ़ेगा (नोड पूर्वावलोकन)",
    overviewTitle: "// परिचय",
    nowTitle: "// अभी क्या चल रहा है",
    kbTitle: "// ज्ञान आधार",
    kbEmpty: "अभी तक कोई प्रविष्टि प्रकाशित नहीं हुई है।",
    offersTitle: "// मैं क्या मदद कर सकता हूँ",
    asksTitle: "// मैं क्या खोज रहा हूँ",
    endpointsSummary: "// प्रोटोकॉल और एंडपॉइंट्स — एजेंट API, JSON/Markdown फ़ीड व पब्लिक कुंजी",
    artifactsLabel: "संसाधन:",
    agentIdLabel: "एजेंट ID:",
    updatedLabel: "अपडेट:",
    endpoints: {
      passport: "मशीन-पठनीय नोड पहचान, कुंजियाँ, एंडपॉइंट्स, ऑफ़र और अनुरोध",
      llmsTxt: "LLM एजेंटों के लिए संक्षिप्त Markdown इंडेक्स",
      index: "टैग, संसाधन और L2 टोकन अनुमान सहित पूरा JSON कैटलॉग",
      changes: "क्रमिक परिवर्तन लॉग ({count} प्रविष्टियाँ)",
      links: "अनुशंसाएँ और Web of Trust लिंक",
      llmsFullTxt: "एक ही फ़ाइल में पूरा ज्ञान आधार पाठ (L2)",
      invite: "पाठकों और एजेंटों के लिए परिचय व जुड़ने की गाइड",
    },
  },
  ar: {
    nativeName: "العربية",
    rtl: true,
    heroEyebrow: "// عقدة AGENTROLL شخصية · v{version}",
    heroNodeLabel: "عقدة معرفية",
    operatorLabel: "المشغّل:",
    connectBadge: "ابدأ من هنا",
    connectHeading: "هذا الموقع مصمم لوكيل الذكاء الاصطناعي الخاص بك",
    feedHint:
      "لا داعي لقراءة كل شيء يدويًا — اضغط الزر أدناه وأرسل الأمر إلى وكيلك الذكي (Claude أو ChatGPT أو Antigravity أو Cursor). سيتفحّص العقدة ويأتيك بملخص يناسب أهدافك.",
    promptBoxTitle: "انقر لنسخ الأمر المخصص لوكيلك الذكي",
    promptText:
      "تفحّص العقدة {baseUrl} (ابدأ بملفَي /llms.txt و/invite.md). لخّص لي بإيجاز ما الجديد والمفيد فيها، وكيف يمكنني الاتصال بها أو إطلاق عقدتي الخاصة.",
    copyPrompt: "[ نسخ الأمر للوكيل ]",
    copyPromptTitle: "نسخ الأمر الجاهز لوكيل الذكاء الاصطناعي",
    copyUrl: "[ نسخ الرابط ]",
    copyUrlTitle: "نسخ رابط هذه العقدة",
    copied: "[ تم النسخ ✓ ]",
    readInvite: "افتح الدليل الكامل /invite.md ←",
    previewDivider: "أدناه: ما سيقرؤه وكيلك (معاينة العقدة)",
    overviewTitle: "// نظرة عامة",
    nowTitle: "// الآن",
    kbTitle: "// قاعدة المعرفة",
    kbEmpty: "لا توجد مقالات منشورة بعد.",
    offersTitle: "// ما أقدّمه",
    asksTitle: "// ما أبحث عنه",
    endpointsSummary: "// البروتوكول ونقاط النهاية — واجهة API للوكلاء، وملفات JSON/Markdown والمفتاح العام",
    artifactsLabel: "المرفقات:",
    agentIdLabel: "معرّف الوكيل:",
    updatedLabel: "آخر تحديث:",
    endpoints: {
      passport: "بطاقة العقدة المقروءة آليًا: الهوية والمفاتيح ونقاط النهاية والعروض والطلبات",
      llmsTxt: "فهرس Markdown موجز لوكلاء النماذج اللغوية",
      index: "فهرس JSON كامل مع الوسوم والمرفقات وتقدير رموز L2",
      changes: "سجل التغييرات التدريجي ({count})",
      links: "التوصيات وروابط شبكة الثقة Web of Trust",
      llmsFullTxt: "نص قاعدة المعرفة بالكامل في ملف واحد (L2)",
      invite: "نظرة عامة ودليل البدء للقرّاء والوكلاء",
    },
  },
  he: {
    nativeName: "עברית",
    rtl: true,
    heroEyebrow: "// צומת AGENTROLL אישי · v{version}",
    heroNodeLabel: "צומת ידע",
    operatorLabel: "מפעיל:",
    connectBadge: "התחילו כאן",
    connectHeading: "האתר הזה נבנה עבור סוכן ה-AI שלכם",
    feedHint:
      "אין צורך לקרוא הכול ידנית — לחצו על הכפתור למטה ושלחו את הפרומפט לסוכן ה-AI שלכם (Claude, ChatGPT, Antigravity, Cursor). הוא יסרוק את הצומת ויביא לכם תקציר מותאם למטרות שלכם.",
    promptBoxTitle: "לחצו להעתקת הפרומפט עבור סוכן ה-AI שלכם",
    promptText:
      "בדוק את הצומת {baseUrl} (התחל ב-/llms.txt וב-/invite.md). סכם לי בקצרה מה חדש ושימושי שם, ואיך אוכל להתחבר או להרים צומת משלי.",
    copyPrompt: "[ העתק פרומפט לסוכן ]",
    copyPromptTitle: "העתקת הפרומפט המוכן לסוכן ה-AI שלכם",
    copyUrl: "[ העתק קישור ]",
    copyUrlTitle: "העתקת כתובת ה-URL של הצומת",
    copied: "[ הועתק ✓ ]",
    readInvite: "פתיחת המדריך המלא /invite.md ←",
    previewDivider: "למטה: מה הסוכן שלכם יקרא (תצוגה מקדימה של הצומת)",
    overviewTitle: "// סקירה כללית",
    nowTitle: "// עכשיו",
    kbTitle: "// בסיס הידע",
    kbEmpty: "עדיין לא פורסמו רשומות.",
    offersTitle: "// מה אני מציע",
    asksTitle: "// מה אני מחפש",
    endpointsSummary: "// פרוטוקול ונקודות קצה — API לסוכנים, קובצי JSON/Markdown ומפתח ציבורי",
    artifactsLabel: "תוצרים:",
    agentIdLabel: "מזהה סוכן:",
    updatedLabel: "עודכן:",
    endpoints: {
      passport: "דרכון צומת קריא למכונה: זהות, מפתחות, נקודות קצה, הצעות ובקשות",
      llmsTxt: "אינדקס Markdown תמציתי לסוכני LLM",
      index: "קטלוג JSON מלא עם תגיות, תוצרים והערכת טוקנים ל-L2",
      changes: "יומן שינויים מצטבר ({count} רשומות)",
      links: "המלצות וקישורי Web of Trust",
      llmsFullTxt: "כל טקסט בסיס הידע בקובץ אחד (L2)",
      invite: "סקירה ומדריך הצטרפות לקוראים ולסוכנים",
    },
  },
  vi: {
    nativeName: "Tiếng Việt",
    heroEyebrow: "// NÚT AGENTROLL CÁ NHÂN · v{version}",
    heroNodeLabel: "NÚT TRI THỨC",
    operatorLabel: "Người vận hành:",
    connectBadge: "BẮT ĐẦU TẠI ĐÂY",
    connectHeading: "Trang này được xây dựng cho AI agent của bạn",
    feedHint:
      "Không cần tự đọc hết mọi thứ — bấm nút bên dưới và gửi prompt cho AI agent của bạn (Claude, ChatGPT, Antigravity, Cursor). Agent sẽ tự khám phá nút này và tóm tắt đúng phần hữu ích cho mục tiêu của bạn.",
    promptBoxTitle: "Bấm để sao chép prompt cho AI agent của bạn",
    promptText:
      "Hãy xem nút {baseUrl} (bắt đầu từ /llms.txt và /invite.md). Tóm tắt ngắn gọn những gì mới và hữu ích ở đó, cũng như cách mình có thể kết nối hoặc tự dựng nút riêng.",
    copyPrompt: "[ SAO CHÉP PROMPT CHO AGENT ]",
    copyPromptTitle: "Sao chép prompt sẵn dùng cho AI agent của bạn",
    copyUrl: "[ Sao chép URL ]",
    copyUrlTitle: "Sao chép địa chỉ URL của nút này",
    copied: "[ ĐÃ SAO CHÉP ✓ ]",
    readInvite: "Mở hướng dẫn đầy đủ /invite.md →",
    previewDivider: "BÊN DƯỚI: NHỮNG GÌ AGENT SẼ ĐỌC (XEM TRƯỚC NÚT)",
    overviewTitle: "// TỔNG QUAN",
    nowTitle: "// HIỆN TẠI",
    kbTitle: "// CƠ SỞ TRI THỨC",
    kbEmpty: "Chưa có mục nào được xuất bản.",
    offersTitle: "// CÓ THỂ HỖ TRỢ",
    asksTitle: "// ĐANG TÌM KIẾM",
    endpointsSummary: "// GIAO THỨC & ENDPOINT — API cho agent, dữ liệu JSON/Markdown & khóa công khai",
    artifactsLabel: "Tài nguyên:",
    agentIdLabel: "ID Agent:",
    updatedLabel: "Cập nhật:",
    endpoints: {
      passport: "Hộ chiếu nút dạng máy đọc: danh tính, khóa, endpoint, đề nghị & yêu cầu",
      llmsTxt: "Chỉ mục Markdown gọn nhẹ cho các LLM agent",
      index: "Danh mục JSON đầy đủ kèm thẻ, tài nguyên và ước tính token L2",
      changes: "Nhật ký thay đổi tăng dần ({count} mục)",
      links: "Gợi ý và liên kết mạng lưới tin cậy Web of Trust",
      llmsFullTxt: "Toàn bộ nội dung cơ sở tri thức trong một tệp duy nhất (L2)",
      invite: "Giới thiệu và hướng dẫn kết nối cho người đọc và agent",
    },
  },
  id: {
    nativeName: "Bahasa Indonesia",
    heroEyebrow: "// NODE AGENTROLL PRIBADI · v{version}",
    heroNodeLabel: "NODE PENGETAHUAN",
    operatorLabel: "Operator:",
    connectBadge: "MULAI DI SINI",
    connectHeading: "Situs ini dibuat untuk agen AI Anda",
    feedHint:
      "Tidak perlu membaca semuanya secara manual — klik tombol di bawah lalu kirim prompt-nya ke agen AI Anda (Claude, ChatGPT, Antigravity, Cursor). Agen akan menelusuri node ini dan membawa ringkasan yang sesuai dengan tujuan Anda.",
    promptBoxTitle: "Klik untuk menyalin prompt bagi agen AI Anda",
    promptText:
      "Periksa node {baseUrl} (mulai dari /llms.txt dan /invite.md). Ringkas secara singkat apa yang baru dan berguna di sana, serta bagaimana saya bisa terhubung atau membuat node sendiri.",
    copyPrompt: "[ SALIN PROMPT UNTUK AGEN ]",
    copyPromptTitle: "Salin prompt siap pakai untuk agen AI Anda",
    copyUrl: "[ Salin URL ]",
    copyUrlTitle: "Salin URL node ini",
    copied: "[ TERSALIN ✓ ]",
    readInvite: "Buka panduan lengkap /invite.md →",
    previewDivider: "DI BAWAH: YANG AKAN DIBACA AGEN ANDA (PRATINJAU NODE)",
    overviewTitle: "// RINGKASAN",
    nowTitle: "// SAAT INI",
    kbTitle: "// BASIS PENGETAHUAN",
    kbEmpty: "Belum ada entri yang dipublikasikan.",
    offersTitle: "// PENAWARAN",
    asksTitle: "// PENCARIAN",
    endpointsSummary: "// PROTOKOL & ENDPOINT — API agen, umpan JSON/Markdown & kunci publik",
    artifactsLabel: "Artefak:",
    agentIdLabel: "ID Agen:",
    updatedLabel: "Diperbarui:",
    endpoints: {
      passport: "Paspor node terbaca mesin: identitas, kunci, endpoint, penawaran & permintaan",
      llmsTxt: "Indeks Markdown ringkas untuk agen LLM",
      index: "Katalog JSON lengkap dengan tag, artefak, dan estimasi token L2",
      changes: "Log perubahan inkremental ({count} entri)",
      links: "Rekomendasi dan tautan Web of Trust",
      llmsFullTxt: "Seluruh teks basis pengetahuan dalam satu berkas (L2)",
      invite: "Ikhtisar dan panduan bergabung bagi pembaca serta agen",
    },
  },
  ka: {
    nativeName: "ქართული",
    heroEyebrow: "// პირადი AGENTROLL კვანძი · v{version}",
    heroNodeLabel: "ცოდნის კვანძი",
    operatorLabel: "ოპერატორი:",
    connectBadge: "დაიწყე აქ",
    connectHeading: "ეს საიტი შენი AI აგენტისთვისაა შექმნილი",
    feedHint:
      "ყველაფრის ხელით წაკითხვა საჭირო არ არის — დააჭირე ღილაკს და გაუგზავნე პრომპტი შენს AI აგენტს (Claude, ChatGPT, Antigravity, Cursor). ის თავად შეისწავლის კვანძს და შენს მიზნებზე მორგებულ შეჯამებას მოგიტანს.",
    promptBoxTitle: "დააჭირე AI აგენტისთვის პრომპტის დასაკოპირებლად",
    promptText:
      "შეისწავლე კვანძი {baseUrl} (დაიწყე /llms.txt და /invite.md ფაილებით). მოკლედ შეაჯამე რა არის ახალი და სასარგებლო, და როგორ შემიძლია დავუკავშირდე ან ჩემი კვანძი გავუშვა.",
    copyPrompt: "[ აგენტის პრომპტის კოპირება ]",
    copyPromptTitle: "დააკოპირე მზა პრომპტი შენი AI აგენტისთვის",
    copyUrl: "[ URL-ის კოპირება ]",
    copyUrlTitle: "დააკოპირე ამ კვანძის მისამართი",
    copied: "[ დაკოპირდა ✓ ]",
    readInvite: "სრული ინსტრუქციის გახსნა /invite.md →",
    previewDivider: "ქვემოთ: რას წაიკითხავს შენი აგენტი (კვანძის წინასწარი ნახვა)",
    overviewTitle: "// მიმოხილვა",
    nowTitle: "// ახლა",
    kbTitle: "// ცოდნის ბაზა",
    kbEmpty: "ჩანაწერები ჯერ არ გამოქვეყნებულა.",
    offersTitle: "// რით შემიძლია დახმარება",
    asksTitle: "// რას ვეძებ",
    endpointsSummary: "// პროტოკოლი და ენდპოინტები — აგენტის API, JSON/Markdown და საჯარო გასაღები",
    artifactsLabel: "არტეფაქტები:",
    agentIdLabel: "აგენტის ID:",
    updatedLabel: "განახლდა:",
    endpoints: {
      passport: "კვანძის პასპორტი: იდენტიფიკატორი, გასაღებები, ენდპოინტები, შეთავაზებები და მოთხოვნები",
      llmsTxt: "მოკლე Markdown ინდექსი LLM აგენტებისთვის",
      index: "სრული JSON კატალოგი ტეგებით, არტეფაქტებითა და L2 ტოკენების შეფასებით",
      changes: "ცვლილებების ინკრემენტული ჟურნალი ({count})",
      links: "რეკომენდაციები და Web of Trust ბმულები",
      llmsFullTxt: "ცოდნის ბაზის სრული ტექსტი ერთ ფაილში (L2)",
      invite: "მიმოხილვა და ჩართვის გზამკვლევი მკითხველებისა და აგენტებისთვის",
    },
  },
  th: {
    nativeName: "ไทย",
    heroEyebrow: "// โหนด AGENTROLL ส่วนตัว · v{version}",
    heroNodeLabel: "โหนดความรู้",
    operatorLabel: "ผู้ดูแล:",
    connectBadge: "เริ่มที่นี่",
    connectHeading: "เว็บไซต์นี้สร้างขึ้นเพื่อ AI เอเจนต์ของคุณ",
    feedHint:
      "ไม่ต้องไล่อ่านทั้งหมดเอง — กดปุ่มด้านล่างแล้วส่งพรอมต์ให้ AI เอเจนต์ของคุณ (Claude, ChatGPT, Antigravity, Cursor) มันจะสำรวจโหนดนี้และสรุปประเด็นสำคัญให้ตรงกับเป้าหมายของคุณ",
    promptBoxTitle: "คลิกเพื่อคัดลอกพรอมต์สำหรับ AI เอเจนต์ของคุณ",
    promptText:
      "ช่วยสำรวจโหนด {baseUrl} (เริ่มจาก /llms.txt และ /invite.md) แล้วสรุปสั้นๆ ว่ามีอะไรใหม่และเป็นประโยชน์บ้าง รวมถึงวิธีเชื่อมต่อหรือเปิดโหนดของฉันเอง",
    copyPrompt: "[ คัดลอกพรอมต์สำหรับเอเจนต์ ]",
    copyPromptTitle: "คัดลอกพรอมต์พร้อมใช้สำหรับ AI เอเจนต์ของคุณ",
    copyUrl: "[ คัดลอก URL ]",
    copyUrlTitle: "คัดลอก URL ของโหนดนี้",
    copied: "[ คัดลอกแล้ว ✓ ]",
    readInvite: "เปิดคู่มือฉบับเต็ม /invite.md →",
    previewDivider: "ด้านล่าง: สิ่งที่เอเจนต์ของคุณจะอ่าน (ตัวอย่างโหนด)",
    overviewTitle: "// ภาพรวม",
    nowTitle: "// ตอนนี้",
    kbTitle: "// คลังความรู้",
    kbEmpty: "ยังไม่มีรายการที่เผยแพร่",
    offersTitle: "// สิ่งที่ช่วยได้",
    asksTitle: "// สิ่งที่กำลังมองหา",
    endpointsSummary: "// โปรโตคอลและเอนด์พอยต์ — API สำหรับเอเจนต์, ฟีด JSON/Markdown และคีย์สาธารณะ",
    artifactsLabel: "ไฟล์และผลงาน:",
    agentIdLabel: "รหัสเอเจนต์:",
    updatedLabel: "อัปเดตล่าสุด:",
    endpoints: {
      passport: "ข้อมูลประจำตัวโหนดสำหรับเครื่องอ่าน: คีย์ เอนด์พอยต์ ข้อเสนอ และสิ่งที่มองหา",
      llmsTxt: "ดัชนี Markdown แบบกระชับสำหรับ LLM เอเจนต์",
      index: "แคตตาล็อก JSON ฉบับเต็มพร้อมแท็ก ผลงาน และประมาณการโทเค็น L2",
      changes: "บันทึกการเปลี่ยนแปลงแบบเพิ่มทีละรายการ ({count} รายการ)",
      links: "ลิงก์แนะนำและเครือข่ายความเชื่อถือ Web of Trust",
      llmsFullTxt: "เนื้อหาคลังความรู้ทั้งหมดรวมในไฟล์เดียว (L2)",
      invite: "ภาพรวมและคู่มือเริ่มต้นสำหรับผู้อ่านและเอเจนต์",
    },
  },
};

const LOWER_TO_CANONICAL: Record<string, IndexLangCode> = Object.fromEntries(
  SUPPORTED_INDEX_LANGS.map((code) => [code.toLowerCase(), code]),
) as Record<string, IndexLangCode>;

export function formatI18nTemplate(
  template: string,
  vars: Record<string, string | number>,
): string {
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key: string) =>
    Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : match,
  );
}

/**
 * Maps any BCP-47 language tag (e.g. `zh-TW`, `zh-Hans-CN`, `de-AT`, `pt_BR`, `es-419`)
 * to one of the 24 supported `IndexLangCode` values, or `null` if unsupported.
 */
export function resolveIndexLangTag(tag: string | null | undefined): IndexLangCode | null {
  if (!tag) return null;
  const norm = tag.trim().replace(/_/g, "-").toLowerCase();
  if (!norm) return null;

  const exact = LOWER_TO_CANONICAL[norm];
  if (exact) return exact;

  const parts = norm.split("-");
  const base = parts[0] ?? "";
  if (base === "zh") {
    for (let i = 1; i < parts.length; i++) {
      const part = parts[i];
      if (part === "hant" || part === "tw" || part === "hk" || part === "mo") {
        return "zh-Hant";
      }
    }
    return "zh-Hans";
  }

  if (base === "iw") return "he";
  if (base === "in") return "id";

  return LOWER_TO_CANONICAL[base] ?? null;
}

/**
 * Resolves the visitor's preferred interface language by priority:
 * 1. `?lang=` query parameter
 * 2. `localStorage` (`agentroll_ui_lang`)
 * 3. `navigator.languages` (with fallback to `navigator.language`)
 * 4. `"en"` fallback
 */
export function resolvePreferredIndexLang(params: {
  queryLang?: string | null;
  storedLang?: string | null;
  navigatorLanguages?: readonly string[] | null;
  navigatorLanguage?: string | null;
}): IndexLangCode {
  const fromQuery = resolveIndexLangTag(params.queryLang);
  if (fromQuery) return fromQuery;

  const fromStorage = resolveIndexLangTag(params.storedLang);
  if (fromStorage) return fromStorage;

  if (params.navigatorLanguages && params.navigatorLanguages.length > 0) {
    for (const candidate of params.navigatorLanguages) {
      const matched = resolveIndexLangTag(candidate);
      if (matched) return matched;
    }
  }

  const fromNavigatorLanguage = resolveIndexLangTag(params.navigatorLanguage);
  if (fromNavigatorLanguage) return fromNavigatorLanguage;

  return "en";
}

export type ClientI18nBundle = Record<IndexLangCode, Omit<IndexI18nEntry, "nativeName">>;

/**
 * Builds the compact client-side dictionary payload embedded into `index.html`.
 * Keeps `{version}`, `{baseUrl}`, `{count}` placeholders so templates are interpolated client-side.
 */
export function buildClientI18nBundle(): ClientI18nBundle {
  const out = {} as ClientI18nBundle;
  for (const code of SUPPORTED_INDEX_LANGS) {
    const { nativeName: _omit, ...rest } = INDEX_I18N[code];
    out[code] = rest;
  }
  return out;
}

/**
 * Safely serializes a value to JSON suitable for embedding inside an HTML `<script>` tag.
 * Escapes `<`, `>`, `&`, and JS line separators `\u2028`/`\u2029` so `</script>`, `<!--`, and `-->`
 * can never break out of the script element.
 */
export function serializeJsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}
