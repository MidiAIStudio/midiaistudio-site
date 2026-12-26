window.MIDIAI_CONFIG = {
  buildTag: "v133-license-dropdown",
  seo: {
    // Paste Google Search Console HTML tag verification code value here
    googleSiteVerification: "",
    // Paste Bing Webmaster Tools meta verification code here
    bingSiteVerification: ""
  },
  firebase: {
    apiKey: "AIzaSyAAS0fFhGk9zHz0eb3XtNob42g3OvYdDiA",
    authDomain: "midiaistudio.firebaseapp.com",
    projectId: "midiaistudio",
    storageBucket: "midiaistudio.firebasestorage.app",
    messagingSenderId: "885790552640",
    appId: "1:885790552640:web:19c818b18a18b9d0a965a5",
    measurementId: "G-L1YHRBLDN9"
  },
  paypalClientId: "AafmcwWdMmC_lPmBJ1U0cnMqVml00HjXv0PO6MrE_Ev2PyeqhMTpRxCpbmYIlijp1w3DTbJHIXW8x7rA",
  functionsBaseUrl: "https://us-central1-midiaistudio.cloudfunctions.net",
  functionsBaseUrlSeoul: "https://asia-northeast3-midiaistudio.cloudfunctions.net",
  // Deployed in asia-northeast3 and checked in an isolated test.
  // A name missing here keeps using functionsBaseUrl (us-central1).
  // Grant/deduct and overview names are listed as pairs. The 404 fallback
  // stays inside one region and does not replay a write on the other region.
  seoulFunctionNames: [
    "getBankTransferPublicConfig",
    "createBankTransferRequest",
    "cancelBankTransferRequest",
    "manageBankTransferAdmin",
    "getPointProducts",
    "getCreditProducts",
    "getPublicCatalog",
    "getCreditBalanceV2",
    "listCreditLedgerV2",
    "adminGrantCredits",
    "adminDeductCredits",
    "adminGrantPoints",
    "adminDeductPoints",
    "adminCreditOverview",
    "adminPointOverview",
    "grantBulkCredits",
    "sendAdminBulkEmail",
    "adminScheduledEmail",
    "getWelcomeBenefitConfig",
    "saveWelcomeBenefitConfig",
    "previewWelcomeBenefitEmail",
    "recordAccessInfo",
    "boardFileProxy",
    "getPublicFxRate",
    "supportAiReply",
    "supportAiHandoffSummary",
    "supportCreateOfficialFromAi",
    "supportCloseTicket",
    "checkPurchaseEligibility",
    "createPurchaseQuote",
    "createCreditPurchaseQuote",
    "createStudioCheckoutSession",
    "redeemStudioCheckoutSession",
    "getStudioCheckoutSession",
    "creditPortOnePurchase",
    "creditPortOnePointPurchase",
    "releasePurchaseLock",
    "createPayPalOrder",
    "capturePayPalOrder",
    "verifyPortOnePaymentAndIssueLicense",
    "syncPortOnePaymentStatus",
    "adminCancelPortOnePayment",
    "submitAssistantEvaluation",
    "adminListAssistantEvaluations",
    "adminExportAssistantEvaluations",
    "adminUpdateAssistantEvaluation"
  ],
  functionsBaseFor(name) {
    const listed = Array.isArray(this.seoulFunctionNames) && this.seoulFunctionNames.indexOf(name) !== -1;
    const base = listed ? this.functionsBaseUrlSeoul : this.functionsBaseUrl;
    return String(base || "").replace(/\/$/, "");
  },
  currency: "KRW",
  priceValue: "129000",
  priceDisplay: "129,000원",
  priceValueKr: "129000",
  priceDisplayKr: "129,000원",
  currencyGlobal: "USD",
  priceValueGlobal: "89.00",
  priceDisplayGlobal: "$89 USD",
  plan: "lifetime",
  // PortOne V2 client keys (browser-safe channel keys only — NEVER put API Secret here).
  // Go-live: replace the KakaoPay channel key below with your live channel key from PortOne Console,
  // then set portoneMode to "live". Keep storeId unless PortOne issues a different store.
  portoneStoreId: "store-034b6f5a-1dd6-4ee9-a83d-4fe7d8dfb6dd",
  portoneKakaoPayChannelKey: "channel-key-a7bc78b0-3724-42cd-a049-25f54563e2b6",
  portoneInicisChannelKey: "channel-key-52136d4d-abc7-4640-9107-5d4cae4a8e24", // test (optional)
  portoneMode: "live", // "test" | "live"
  portoneProductId: "midiai-lifetime",
  portoneOrderName: "MidiAI Studio Lifetime License",
  // Emergency only. false = sell Credit packs whose catalog status is active.
  // true = hide/block ALL Credit sales regardless of catalog status.
  CREDIT_SALES_KILL_SWITCH: false,
  creditSalesKillSwitch: false,
  // Legacy Mirelo-only packs retired — always false (unified general credits).
  MIRELO_CREDIT_SALES_ENABLED: false,
  mireloCreditSalesEnabled: false,
  supportDiscordUrl: ""
};
