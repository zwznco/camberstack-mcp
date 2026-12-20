/**
 * "Would any of these be worth paying for?" (projects/camberstack/PAY-SURVEY.md, drafted 2026-12-20). An announcement
 * preset (announce.ts, audience `barely_used`) to Free users who connected but made fewer than 5 calls: tool calls show
 * they stopped before asking anything, never why. Each answer is a signed one-click link. Four are automations that don't
 * exist yet (the email says so); the other three tell us these users weren't going to pay for one.
 *
 * Language (operator, 2026-12-20: replies come better in the reader's own language): survey.ts langOf, i.e. the browser's
 * language at sign-in (users.locale), else the time zone's. Neither was known for 105 of the 112 barely-used users, so an
 * English email opens with a row of links, each written in its own language, to the same question on a page in that
 * language with the reader's own answer links (/pick/q). An answer page reached from an English link follows the browser.
 *
 * Clicks are kept in survey_answers (survey = PAY_SURVEY, lang = the page's language), every click; the admin counts each
 * user's latest. The answer page offers a box to say more (stored in `feedback`, mailed to the operator like any message).
 * Link scanners: as in survey.ts, the GET page records nothing and posts the answer from JavaScript.
 */
import express, { type Express } from "express";
import type { DB } from "./db.js";
import { now } from "./db.js";
import { safeEqual, sign } from "./crypto.js";
import { esc } from "./pages.js";
import { LANGS, langOfBrowser, type Lang } from "./survey.js";

export const PAY_SURVEY = "pay-2026-12";
export const PAY_KEYS = ["waste", "conversions", "policy", "budget", "start", "no_ads", "looking"] as const;
export type PayChoice = typeof PAY_KEYS[number];
/** The answers that name an automation; the rest are controls (PAY-SURVEY.md §Decision rule). */
export const AUTOMATIONS: PayChoice[] = ["waste", "conversions", "policy", "budget"];
const NOTE_MAX = 5000;

interface PayCopy {
  subject: string; hi: string; intro: string; question: string; options: Record<PayChoice, string>; outro: string; bye: string;
  /** Answer page. */
  thanks: string; your: string; button: string; note: string; send: string; noted: string; invalid: string;
  /** What the answer page adds for these two; the three examples to ask, then a line on approval. */
  start: [string, string, string, string, string]; noAds: string;
  /** The language row's link to this language, written in it. */
  readIn: string;
}

const COPY: Record<Lang, PayCopy> = {
  en: {
    subject: "Would any of these be worth paying for?", hi: "Hi,",
    intro: "You connected Camberstack to your Google account but haven't used it much, and I'd like to understand why. I'm Adam, and I built it.",
    question: "Which of these, done for you automatically, would be worth paying for? One click is your answer, no reply needed. None of them runs on its own yet: your click decides which I build first.",
    options: {
      waste: "Stop wasted spend: each week, find search terms that cost money but never convert, and block them once I approve",
      conversions: "Watch my conversion tracking: tell me when conversions stop recording, with the fix ready",
      policy: "Catch disapproved ads: tell me when Google rejects an ad, with a compliant rewrite ready",
      budget: "Guard my budget: tell me when spend jumps or a campaign stops showing ads",
      start: "I didn't know what to ask it: show me where to start",
      no_ads: "I don't run Google Ads",
      looking: "I was just looking",
    },
    outro: "Or just reply to this email. I read every one.", bye: "Thanks,",
    thanks: "Thanks", your: "Your answer: {choice}.", button: "Send my answer",
    note: "Anything to add? What would make Camberstack worth paying for? (optional)", send: "Send",
    noted: "Got it. I read every one. You can close this page.", invalid: "This link isn't valid. Thanks anyway!",
    start: ["Three things to ask your AI (ChatGPT or Claude) in a chat with Camberstack connected:",
      "Which search terms wasted the most money last month?", "Is my conversion tracking working?",
      "What should I fix first in my Google Ads account?", "Every change it suggests waits for your approval, and you can undo it."],
    noAds: "Camberstack works without Google Ads too. Ask your AI which searches find your site (Search Console), where your visitors come from (Google Analytics), why products are rejected (Merchant Center), or whether your tags fire (Tag Manager).",
    readIn: "Read in English",
  },
  pt: {
    subject: "Algum destes valeria a pena pagar?", hi: "Olá,",
    intro: "Você conectou o Camberstack à sua conta do Google, mas quase não o usou, e eu gostaria de entender por quê. Sou o Adam, eu o criei.",
    question: "Qual destes, feito automaticamente para você, valeria a pena pagar? Um clique já é a sua resposta, não precisa responder ao e-mail. Nenhum deles funciona sozinho ainda: o seu clique decide qual eu construo primeiro.",
    options: {
      waste: "Parar o gasto desperdiçado: toda semana, encontrar termos de pesquisa que custam dinheiro e nunca convertem, e bloqueá-los quando eu aprovar",
      conversions: "Vigiar meu acompanhamento de conversões: me avisar quando as conversões pararem de ser registradas, com a correção pronta",
      policy: "Pegar anúncios reprovados: me avisar quando o Google reprovar um anúncio, com uma versão corrigida pronta",
      budget: "Proteger meu orçamento: me avisar quando o gasto disparar ou uma campanha parar de exibir anúncios",
      start: "Eu não sabia o que perguntar: me mostre por onde começar",
      no_ads: "Eu não uso o Google Ads",
      looking: "Eu só estava dando uma olhada",
    },
    outro: "Ou simplesmente responda a este e-mail. Eu leio todos.", bye: "Obrigado,",
    thanks: "Obrigado", your: "Sua resposta: {choice}.", button: "Enviar minha resposta",
    note: "Quer acrescentar algo? O que faria o Camberstack valer a pena pagar? (opcional)", send: "Enviar",
    noted: "Recebido. Eu leio todos. Pode fechar esta página.", invalid: "Este link não é válido. Obrigado mesmo assim!",
    start: ["Três coisas para perguntar à sua IA (ChatGPT ou Claude) numa conversa com o Camberstack conectado:",
      "Quais termos de pesquisa desperdiçaram mais dinheiro no mês passado?", "Meu acompanhamento de conversões está funcionando?",
      "O que devo corrigir primeiro na minha conta do Google Ads?", "Toda alteração que ela sugerir espera a sua aprovação, e você pode desfazê-la."],
    noAds: "O Camberstack também funciona sem o Google Ads. Pergunte à sua IA quais pesquisas encontram o seu site (Search Console), de onde vêm os visitantes (Google Analytics), por que produtos são reprovados (Merchant Center) ou se as suas tags disparam (Tag Manager).",
    readIn: "Ler em português",
  },
  es: {
    subject: "¿Pagarías por alguna de estas?", hi: "Hola:",
    intro: "Conectaste Camberstack a tu cuenta de Google, pero casi no lo has usado, y me gustaría entender por qué. Soy Adam, lo creé yo.",
    question: "¿Por cuál de estas, hecha automáticamente para ti, valdría la pena pagar? Un clic es tu respuesta, no hace falta contestar. Ninguna funciona sola todavía: tu clic decide cuál construyo primero.",
    options: {
      waste: "Frenar el gasto desperdiciado: cada semana, encontrar términos de búsqueda que cuestan dinero y nunca convierten, y bloquearlos cuando yo lo apruebe",
      conversions: "Vigilar mi seguimiento de conversiones: avisarme cuando las conversiones dejen de registrarse, con la solución lista",
      policy: "Detectar anuncios rechazados: avisarme cuando Google rechace un anuncio, con una versión corregida lista",
      budget: "Proteger mi presupuesto: avisarme cuando el gasto se dispare o una campaña deje de mostrar anuncios",
      start: "No sabía qué preguntarle: muéstrame por dónde empezar",
      no_ads: "No uso Google Ads",
      looking: "Solo estaba mirando",
    },
    outro: "O simplemente responde a este correo. Leo todas las respuestas.", bye: "Gracias,",
    thanks: "Gracias", your: "Tu respuesta: {choice}.", button: "Enviar mi respuesta",
    note: "¿Algo que añadir? ¿Qué haría que valiera la pena pagar por Camberstack? (opcional)", send: "Enviar",
    noted: "Recibido. Leo todas. Puedes cerrar esta página.", invalid: "Este enlace no es válido. ¡Gracias de todos modos!",
    start: ["Tres cosas que puedes preguntarle a tu IA (ChatGPT o Claude) en un chat con Camberstack conectado:",
      "¿Qué términos de búsqueda desperdiciaron más dinero el mes pasado?", "¿Funciona mi seguimiento de conversiones?",
      "¿Qué debería arreglar primero en mi cuenta de Google Ads?", "Cada cambio que sugiera espera tu aprobación, y puedes deshacerlo."],
    noAds: "Camberstack también funciona sin Google Ads. Pregúntale a tu IA qué búsquedas encuentran tu sitio (Search Console), de dónde vienen tus visitantes (Google Analytics), por qué se rechazan tus productos (Merchant Center) o si tus etiquetas se activan (Tag Manager).",
    readIn: "Leer en español",
  },
  ar: {
    subject: "هل يستحق أيٌّ من هذه أن تدفع مقابله؟", hi: "مرحبًا،",
    intro: "لقد ربطت Camberstack بحساب Google الخاص بك لكنك لم تستخدمه كثيرًا، وأودّ أن أفهم السبب. أنا آدم، وأنا من أنشأه.",
    question: "أيٌّ من هذه، إذا تم تلقائيًا من أجلك، يستحق أن تدفع مقابله؟ نقرة واحدة هي إجابتك، ولا حاجة إلى الرد. لا يعمل أيٌّ منها تلقائيًا بعد: نقرتك تحدد ما أبنيه أولًا.",
    options: {
      waste: "إيقاف الإنفاق المهدر: كل أسبوع، العثور على عبارات البحث التي تكلّف مالًا ولا تحقق إحالات ناجحة، وحظرها بعد موافقتي",
      conversions: "مراقبة تتبّع الإحالات الناجحة: إبلاغي عندما تتوقف الإحالات الناجحة عن التسجيل، مع الإصلاح جاهزًا",
      policy: "رصد الإعلانات المرفوضة: إبلاغي عندما يرفض Google إعلانًا، مع نسخة معدّلة جاهزة",
      budget: "حماية ميزانيتي: إبلاغي عندما يقفز الإنفاق أو تتوقف حملة عن عرض الإعلانات",
      start: "لم أكن أعرف ماذا أسأل: أرني من أين أبدأ",
      no_ads: "لا أستخدم Google Ads",
      looking: "كنت أتصفح فقط",
    },
    outro: "أو ببساطة ردّ على هذه الرسالة. أقرأ كل الردود.", bye: "شكرًا،",
    thanks: "شكرًا", your: "إجابتك: {choice}.", button: "إرسال إجابتي",
    note: "هل تريد إضافة شيء؟ ما الذي يجعل Camberstack يستحق الدفع مقابله؟ (اختياري)", send: "إرسال",
    noted: "تم الاستلام. أقرأ كل الردود. يمكنك إغلاق هذه الصفحة.", invalid: "هذا الرابط غير صالح. شكرًا على أي حال!",
    start: ["ثلاثة أشياء تسأل عنها الذكاء الاصطناعي (ChatGPT أو Claude) في محادثة مع Camberstack متصلًا:",
      "ما عبارات البحث التي أهدرت أكبر قدر من المال الشهر الماضي؟", "هل يعمل تتبّع الإحالات الناجحة لديّ؟",
      "ما الذي يجب أن أصلحه أولًا في حساب Google Ads الخاص بي؟", "كل تغيير يقترحه ينتظر موافقتك، ويمكنك التراجع عنه."],
    noAds: "يعمل Camberstack أيضًا بدون Google Ads. اسأل الذكاء الاصطناعي عن عمليات البحث التي تجد موقعك (Search Console)، ومن أين يأتي زوارك (Google Analytics)، ولماذا تُرفض منتجاتك (Merchant Center)، أو ما إذا كانت علاماتك تعمل (Tag Manager).",
    readIn: "اقرأ بالعربية",
  },
  tr: {
    subject: "Bunlardan herhangi biri için ödeme yapmaya değer mi?", hi: "Merhaba,",
    intro: "Camberstack'i Google hesabınıza bağladınız ama pek kullanmadınız, nedenini anlamak istiyorum. Ben Adam, onu ben geliştirdim.",
    question: "Bunlardan hangisi, sizin için otomatik olarak yapılsa, ödeme yapmaya değer olurdu? Tek bir tıklama cevabınızdır, yanıt vermenize gerek yok. Hiçbiri henüz kendi kendine çalışmıyor: tıklamanız hangisini önce yapacağıma karar verir.",
    options: {
      waste: "Boşa harcamayı durdurmak: her hafta, para harcayıp hiç dönüşüm getirmeyen arama terimlerini bulmak ve onayımla engellemek",
      conversions: "Dönüşüm izlememi gözlemek: dönüşümler kaydedilmeyi bıraktığında bana haber vermek, düzeltme hazır olarak",
      policy: "Reddedilen reklamları yakalamak: Google bir reklamı reddettiğinde bana haber vermek, uygun bir yeni metin hazır olarak",
      budget: "Bütçemi korumak: harcama fırladığında veya bir kampanya reklam göstermeyi bıraktığında bana haber vermek",
      start: "Ne soracağımı bilmiyordum: bana nereden başlayacağımı göster",
      no_ads: "Google Ads kullanmıyorum",
      looking: "Sadece bakıyordum",
    },
    outro: "Ya da bu e-postayı yanıtlayın. Hepsini okuyorum.", bye: "Teşekkürler,",
    thanks: "Teşekkürler", your: "Cevabınız: {choice}.", button: "Cevabımı gönder",
    note: "Eklemek istediğiniz bir şey var mı? Camberstack'i ödemeye değer kılan ne olurdu? (isteğe bağlı)", send: "Gönder",
    noted: "Aldım. Hepsini okuyorum. Bu sayfayı kapatabilirsiniz.", invalid: "Bu bağlantı geçerli değil. Yine de teşekkürler!",
    start: ["Camberstack bağlıyken yapay zekanıza (ChatGPT veya Claude) sorabileceğiniz üç şey:",
      "Geçen ay en çok parayı hangi arama terimleri boşa harcadı?", "Dönüşüm izlemem çalışıyor mu?",
      "Google Ads hesabımda önce neyi düzeltmeliyim?", "Önerdiği her değişiklik onayınızı bekler ve geri alabilirsiniz."],
    noAds: "Camberstack Google Ads olmadan da çalışır. Yapay zekanıza sitenizi hangi aramaların bulduğunu (Search Console), ziyaretçilerinizin nereden geldiğini (Google Analytics), ürünlerin neden reddedildiğini (Merchant Center) veya etiketlerinizin çalışıp çalışmadığını (Tag Manager) sorun.",
    readIn: "Türkçe oku",
  },
  fr: {
    subject: "L'un de ces services vaudrait-il la peine de payer ?", hi: "Bonjour,",
    intro: "Vous avez connecté Camberstack à votre compte Google, mais vous l'avez peu utilisé, et j'aimerais comprendre pourquoi. Je suis Adam, c'est moi qui l'ai créé.",
    question: "Lequel de ces services, fait automatiquement pour vous, vaudrait la peine de payer ? Un clic suffit, inutile de répondre. Aucun ne fonctionne encore tout seul : votre clic décide lequel je construis en premier.",
    options: {
      waste: "Stopper les dépenses inutiles : chaque semaine, trouver les termes de recherche qui coûtent de l'argent sans jamais convertir, et les bloquer après mon accord",
      conversions: "Surveiller mon suivi des conversions : me prévenir quand les conversions cessent d'être enregistrées, avec la correction prête",
      policy: "Repérer les annonces refusées : me prévenir quand Google refuse une annonce, avec une version conforme prête",
      budget: "Protéger mon budget : me prévenir quand les dépenses s'envolent ou qu'une campagne cesse de diffuser",
      start: "Je ne savais pas quoi lui demander : montrez-moi par où commencer",
      no_ads: "Je n'utilise pas Google Ads",
      looking: "Je regardais simplement",
    },
    outro: "Ou répondez simplement à cet e-mail. Je les lis tous.", bye: "Merci,",
    thanks: "Merci", your: "Votre réponse : {choice}.", button: "Envoyer ma réponse",
    note: "Quelque chose à ajouter ? Qu'est-ce qui ferait que Camberstack vaille la peine de payer ? (facultatif)", send: "Envoyer",
    noted: "Bien reçu. Je les lis tous. Vous pouvez fermer cette page.", invalid: "Ce lien n'est pas valide. Merci quand même !",
    start: ["Trois questions à poser à votre IA (ChatGPT ou Claude) dans une conversation avec Camberstack connecté :",
      "Quels termes de recherche ont gaspillé le plus d'argent le mois dernier ?", "Mon suivi des conversions fonctionne-t-il ?",
      "Que dois-je corriger en premier dans mon compte Google Ads ?", "Chaque modification proposée attend votre accord, et vous pouvez l'annuler."],
    noAds: "Camberstack fonctionne aussi sans Google Ads. Demandez à votre IA quelles recherches mènent à votre site (Search Console), d'où viennent vos visiteurs (Google Analytics), pourquoi des produits sont refusés (Merchant Center) ou si vos balises se déclenchent (Tag Manager).",
    readIn: "Lire en français",
  },
  de: {
    subject: "Wäre Ihnen eines davon etwas wert?", hi: "Hallo,",
    intro: "Sie haben Camberstack mit Ihrem Google-Konto verbunden, es aber kaum genutzt, und ich möchte verstehen, warum. Ich bin Adam und habe es entwickelt.",
    question: "Für welches davon, automatisch für Sie erledigt, würden Sie bezahlen? Ein Klick ist Ihre Antwort, Sie müssen nicht antworten. Noch läuft keines davon von selbst: Ihr Klick entscheidet, was ich zuerst baue.",
    options: {
      waste: "Verschwendete Ausgaben stoppen: jede Woche Suchbegriffe finden, die Geld kosten, aber nie konvertieren, und sie nach meiner Freigabe ausschließen",
      conversions: "Mein Conversion-Tracking überwachen: mir Bescheid geben, wenn keine Conversions mehr erfasst werden, mit fertiger Lösung",
      policy: "Abgelehnte Anzeigen erkennen: mir Bescheid geben, wenn Google eine Anzeige ablehnt, mit einer richtlinienkonformen Neufassung",
      budget: "Mein Budget schützen: mir Bescheid geben, wenn die Ausgaben sprunghaft steigen oder eine Kampagne keine Anzeigen mehr ausliefert",
      start: "Ich wusste nicht, was ich fragen soll: zeig mir, wo ich anfangen kann",
      no_ads: "Ich nutze Google Ads nicht",
      looking: "Ich habe mich nur umgesehen",
    },
    outro: "Oder antworten Sie einfach auf diese E-Mail. Ich lese jede.", bye: "Danke,",
    thanks: "Danke", your: "Ihre Antwort: {choice}.", button: "Antwort senden",
    note: "Möchten Sie etwas ergänzen? Was würde Camberstack für Sie das Geld wert machen? (optional)", send: "Senden",
    noted: "Angekommen. Ich lese jede Nachricht. Sie können diese Seite schließen.", invalid: "Dieser Link ist nicht gültig. Trotzdem danke!",
    start: ["Drei Fragen an Ihre KI (ChatGPT oder Claude) in einem Chat mit verbundenem Camberstack:",
      "Welche Suchbegriffe haben letzten Monat am meisten Geld verschwendet?", "Funktioniert mein Conversion-Tracking?",
      "Was sollte ich in meinem Google Ads-Konto zuerst beheben?", "Jede vorgeschlagene Änderung wartet auf Ihre Freigabe und lässt sich rückgängig machen."],
    noAds: "Camberstack funktioniert auch ohne Google Ads. Fragen Sie Ihre KI, über welche Suchanfragen man Ihre Website findet (Search Console), woher Ihre Besucher kommen (Google Analytics), warum Produkte abgelehnt werden (Merchant Center) oder ob Ihre Tags auslösen (Tag Manager).",
    readIn: "Auf Deutsch lesen",
  },
  zh: {
    subject: "这些功能中，有值得你付费的吗？", hi: "你好，",
    intro: "你把 Camberstack 连接到了你的 Google 账号，但用得不多，我想了解原因。我是 Adam，Camberstack 是我开发的。",
    question: "以下哪一项如果能自动帮你完成，值得你付费？点一下就是你的回答，无需回复邮件。这些功能目前都还不能自动运行：你的选择决定我先做哪一个。",
    options: {
      waste: "减少浪费的花费：每周找出花了钱却从不带来转化的搜索字词，经我批准后屏蔽",
      conversions: "监控我的转化跟踪：转化停止记录时通知我，并准备好修复方案",
      policy: "发现被拒登的广告：Google 拒登广告时通知我，并准备好合规的改写版本",
      budget: "守护我的预算：花费突然上涨或广告系列停止展示广告时通知我",
      start: "我不知道该问什么：告诉我从哪里开始",
      no_ads: "我不投放 Google Ads",
      looking: "我只是随便看看",
    },
    outro: "也可以直接回复这封邮件，每封我都会看。", bye: "谢谢，",
    thanks: "谢谢", your: "你的回答：{choice}。", button: "提交我的回答",
    note: "还有要补充的吗？Camberstack 怎样才值得你付费？（可选）", send: "发送",
    noted: "收到了，每条我都会看。你可以关闭此页面。", invalid: "此链接无效。仍然感谢你！",
    start: ["在连接了 Camberstack 的对话中，可以问你的 AI（ChatGPT 或 Claude）这三件事：",
      "上个月哪些搜索字词浪费的钱最多？", "我的转化跟踪正常吗？",
      "我的 Google Ads 账号应该先修复什么？", "它建议的每项更改都要等你批准，而且可以撤消。"],
    noAds: "没有 Google Ads 也能用 Camberstack。可以问你的 AI：哪些搜索能找到你的网站（Search Console）、访客从哪里来（Google Analytics）、商品为什么被拒（Merchant Center），或者代码是否正常触发（Tag Manager）。",
    readIn: "中文阅读",
  },
};

/** The English label of an answer, for the admin and feedback notes. */
export const PAY_CHOICES: Record<PayChoice, string> = COPY.en.options;
const EN_LINE = "(In English: would any of these be worth paying for? Click any option above.)";

export interface PaySurveyDeps {
  db: DB;
  baseUrl: string;
  signingKey: Buffer;
  /** Stores a note in `feedback` and mails the operator (feedback.ts submitFeedback). */
  submit: (email: string, message: string) => Promise<boolean>;
}

export class PaySurvey {
  constructor(private d: PaySurveyDeps) {}

  private sig(userId: string): string { return sign(this.d.signingKey, `survey:${PAY_SURVEY}:${userId}`); }
  private q(userId: string, lang?: Lang) { return `u=${encodeURIComponent(userId)}${lang ? `&l=${lang}` : ""}&s=${this.sig(userId)}`; }

  /** One answer's link. From an English email it carries no language, so the answer page follows the browser. */
  url(userId: string, c: PayChoice, lang?: Lang): string {
    return `${this.d.baseUrl}/pick?u=${encodeURIComponent(userId)}&c=${c}${lang && lang !== "en" ? `&l=${lang}` : ""}&s=${this.sig(userId)}`;
  }

  /** The question on a page in that language, with the reader's own answer links: the English email's language row. */
  questionUrl(userId: string, lang: Lang): string { return `${this.d.baseUrl}/pick/q?${this.q(userId, lang)}`; }

  /**
   * The email for one recipient, in announce.ts's plain-text format, with their own answer links. English opens with the
   * language row, since English is also what an unknown language gets; any other language ends with one English line.
   */
  email(userId: string, lang: Lang = "en"): { lang: Lang; rtl: boolean; subject: string; body: string } {
    const t = COPY[lang];
    const row = LANGS.filter((l) => l !== "en").map((l) => `[${COPY[l].readIn}](${this.questionUrl(userId, l)})`).join(" · ");
    const opts = PAY_KEYS.map((c) => `- [${t.options[c]}](${this.url(userId, c, lang)})`).join("\n");
    const body = [...(lang === "en" ? [row] : []), t.hi, t.intro, t.question, opts, t.outro, `${t.bye}\nAdam`, ...(lang === "en" ? [] : [EN_LINE])].join("\n\n");
    return { lang, rtl: lang === "ar", subject: t.subject, body };
  }

  /** Each user's latest answer, counted by choice and by the language of the page they answered on. */
  results(): { total: number; byChoice: Record<string, number>; byLang: Record<string, number>; clicks: number; notes: number } {
    const rows = this.d.db.prepare(`SELECT choice, lang FROM survey_answers a WHERE survey = ? AND id = (SELECT max(id) FROM survey_answers b
        WHERE b.survey = a.survey AND b.user_id = a.user_id)`).all(PAY_SURVEY) as { choice: string; lang: string }[];
    const byChoice: Record<string, number> = {}, byLang: Record<string, number> = {};
    for (const r of rows) { byChoice[r.choice] = (byChoice[r.choice] ?? 0) + 1; byLang[r.lang] = (byLang[r.lang] ?? 0) + 1; }
    const clicks = (this.d.db.prepare("SELECT count(*) n FROM survey_answers WHERE survey = ?").get(PAY_SURVEY) as { n: number }).n;
    const notes = (this.d.db.prepare("SELECT count(*) n FROM feedback WHERE message LIKE 'Pay survey: %'").get() as { n: number }).n;
    return { total: rows.length, byChoice, byLang, clicks, notes };
  }

  mount(app: Express, page: (lang: Lang, title: string, body: string) => string): void {
    const parse = (req: express.Request) => {
      const q = req.query as Record<string, unknown>;
      const u = String(q.u ?? ""), c = String(q.c ?? ""), l = String(q.l ?? "");
      // A link with no language (the English email's) follows the browser, so a reader who clicked through still gets theirs.
      const lang: Lang = (LANGS as readonly string[]).includes(l) ? l as Lang : langOfBrowser(req.headers["accept-language"]) ?? "en";
      const signed = !!u && safeEqual(this.sig(u), String(q.s ?? ""));
      return { u, c: c as PayChoice, lang, signed, ok: signed && (PAY_KEYS as readonly string[]).includes(c) };
    };
    const qs = (p: { u: string; c: string; lang: Lang }, s: unknown) => `u=${encodeURIComponent(p.u)}&c=${p.c}&l=${p.lang}&s=${encodeURIComponent(String(s ?? ""))}`;
    const dir = (lang: Lang, html: string) => lang === "ar" ? `<div dir="rtl">${html}</div>` : html;
    const send = (res: express.Response, lang: Lang, title: string, html: string, status = 200) =>
      res.status(status).type("html").send(page(lang, title, dir(lang, html)));
    const invalid = (res: express.Response, lang: Lang) => send(res, lang, COPY[lang].thanks, `<p>${esc(COPY[lang].invalid)}</p>`, 400);
    const after = (c: PayChoice, t: PayCopy) => c === "start"
      ? `<p>${esc(t.start[0])}</p><ul>${t.start.slice(1, 4).map((x) => `<li>${esc(x)}</li>`).join("")}</ul><p>${esc(t.start[4])}</p>`
      : c === "no_ads" ? `<p>${esc(t.noAds)}</p>` : "";
    const answer = (p: { c: PayChoice; lang: Lang }) => {
      const t = COPY[p.lang];
      return `<p>${esc(t.your).replace("{choice}", `<strong>${esc(t.options[p.c])}</strong>`)}</p>${after(p.c, t)}`;
    };
    const noteForm = (p: { u: string; c: string; lang: Lang }, s: unknown) => `<form method="post" action="/pick/note?${qs(p, s)}">
<p><label for="note">${esc(COPY[p.lang].note)}</label></p>
<p><textarea id="note" name="note" rows="6" maxlength="${NOTE_MAX}" style="width:100%;max-width:560px;font:inherit"></textarea></p>
<p><button class="btn" style="border:0;cursor:pointer">${esc(COPY[p.lang].send)}</button></p></form>`;

    app.use("/pick", (_req, res, next) => { res.setHeader("Cache-Control", "no-store"); res.setHeader("X-Robots-Tag", "noindex, nofollow"); next(); });

    // The question in one language (the English email's language row): records nothing, only offers the answer links.
    app.get("/pick/q", (req, res) => {
      const p = parse(req);
      if (!p.signed) return invalid(res, p.lang);
      const t = COPY[p.lang];
      send(res, p.lang, t.subject, `<p>${esc(t.intro)}</p><p>${esc(t.question)}</p>
<ul>${PAY_KEYS.map((c) => `<li><a href="${esc(this.url(p.u, c, p.lang).replace(this.d.baseUrl, ""))}">${esc(t.options[c])}</a></li>`).join("")}</ul>`);
    });

    app.get("/pick", (req, res) => {
      const p = parse(req);
      if (!p.ok) return invalid(res, p.lang);
      // Recorded by the POST, which the script sends at once; the button is for browsers without JavaScript.
      send(res, p.lang, COPY[p.lang].thanks, `<form id="answer" method="post" action="/pick?${qs(p, req.query.s)}">
${answer(p)}<noscript><button class="btn" style="border:0;cursor:pointer">${esc(COPY[p.lang].button)}</button></noscript></form>
<script>fetch(document.getElementById("answer").action,{method:"POST"}).catch(function(){});</script>
${noteForm(p, req.query.s)}`);
    });

    app.post("/pick", (req, res) => {
      const p = parse(req);
      if (!p.ok) { res.status(400).end(); return; }
      // A link for someone who isn't a user (a test copy) records nothing.
      if (this.d.db.prepare("SELECT 1 FROM users WHERE id = ?").get(p.u)) {
        this.d.db.prepare("INSERT INTO survey_answers (survey, user_id, choice, lang, at) VALUES (?, ?, ?, ?, ?)").run(PAY_SURVEY, p.u, p.c, p.lang, now());
      }
      send(res, p.lang, COPY[p.lang].thanks, `${answer(p)}${noteForm(p, req.query.s)}`);
    });

    app.post("/pick/note", express.urlencoded({ extended: false, limit: "16kb" }), async (req, res) => {
      const p = parse(req);
      if (!p.ok) return invalid(res, p.lang);
      const note = String(req.body?.note ?? "").trim().slice(0, NOTE_MAX);
      const u = this.d.db.prepare("SELECT email FROM users WHERE id = ?").get(p.u) as { email: string } | undefined;
      if (u && note.length >= 3) await this.d.submit(u.email, `Pay survey: ${PAY_CHOICES[p.c]} (${p.lang})\n\n${note}`);
      send(res, p.lang, COPY[p.lang].thanks, `<p>${esc(COPY[p.lang].noted)}</p>`);
    });
  }
}
