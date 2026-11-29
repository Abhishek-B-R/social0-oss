/** Keep ids in sync with SIGNUP_SOURCES in backend/server/src/services/onboarding.ts. */
export const SIGNUP_SOURCES = [
  { id: "x", label: "X (Twitter)" },
  { id: "google", label: "Google search" },
  { id: "ai_chat", label: "ChatGPT / Claude / AI chat" },
  { id: "youtube", label: "YouTube" },
  { id: "reddit", label: "Reddit" },
  { id: "linkedin", label: "LinkedIn" },
  { id: "friend", label: "Friend or colleague" },
  { id: "blog", label: "Blog or article" },
  { id: "directory", label: "Product Hunt / directory" },
  { id: "agent_directory", label: "MCP or agent directory" },
  { id: "other", label: "Other" },
] as const;

export type SignupSourceId = (typeof SIGNUP_SOURCES)[number]["id"];
