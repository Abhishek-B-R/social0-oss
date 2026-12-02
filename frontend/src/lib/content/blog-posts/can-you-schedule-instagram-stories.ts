import type { BlogPost } from "../blog-types";

export const canYouScheduleInstagramStories: BlogPost = {
  slug: "can-you-schedule-instagram-stories",
  category: "Platform specs",
  metaTitle: "Can You Schedule Instagram Stories? Yes, Here's How (2026)",
  metaDescription:
    "The Instagram app can't schedule Stories, but Meta Business Suite can, on desktop, with links, stickers and up to 10 photos or videos. Steps, limits and the API route.",
  keywords: [
    "can you schedule instagram stories",
    "can you schedule an instagram story",
    "how to schedule instagram stories",
    "schedule instagram story",
    "schedule ig story",
    "instagram story scheduler",
    "meta business suite schedule story",
  ],
  title: "Can you schedule Instagram Stories?",
  excerpt:
    "Yes, but not in the Instagram app. Meta Business Suite schedules Stories for Instagram and Facebook from your computer. Here is the exact flow, what it can't do, and how third-party tools post Stories.",
  datePublished: "2026-12-02",
  readingMinutes: 4,
  body: [
    {
      type: "paragraph",
      text: "**Short answer:** yes. The Instagram app only schedules posts and Reels, but **Meta Business Suite** on desktop schedules Stories for Instagram, your Facebook Page or both. You need full control or content permission on the account.",
    },
    {
      type: "heading",
      text: "How to schedule a Story in Meta Business Suite",
    },
    {
      type: "list",
      ordered: true,
      items: [
        "Go to Meta Business Suite on a computer and click **Create story** (on the home page or the Content tab).",
        "Under **Post to**, pick your Instagram profile, your Facebook Page, or both.",
        "Under **Media**, click **Add photo/video**. You can add up to 10 photos or videos.",
        "Click **Edit** on each one to crop, trim, add text, mentions or stickers. Click **Add link** for a link sticker.",
        "Under **Scheduling options**, choose **Schedule** and pick the date and time.",
        "Click **Schedule**.",
      ],
    },
    {
      type: "paragraph",
      text: "To find it later: **Content → Stories → Scheduled**. From the **…** menu you can publish it now, reschedule it or delete it.",
    },
    {
      type: "heading",
      text: "What doesn't carry over",
    },
    {
      type: "paragraph",
      text: "Business Suite's editor has text, mentions, stickers and links, but interactive stickers you'd add in the app (polls, questions, music) aren't reliably available there. Stories built around those are still best posted by hand from the app.",
    },
    {
      type: "heading",
      text: "Third-party tools and the API",
    },
    {
      type: "paragraph",
      text: "Meta's Instagram API supports publishing Stories (`media_type=STORIES`) for professional accounts, which is how outside schedulers post them. The same API caps each account at about 100 published posts per 24 hours, and Stories don't support alt text.",
    },
    {
      type: "callout",
      title: "Where Social0 fits",
      text: "Social0 schedules Instagram feed posts, carousels and Reels alongside 8 other networks, but not Stories yet. For Stories, use Business Suite; for everything else in one calendar, use Social0.",
    },
    {
      type: "cta",
      text: "Schedule Instagram posts and Reels next to TikTok, LinkedIn and X. Free for 3 accounts.",
      href: "/features/instagram-scheduler",
      label: "Try the Instagram scheduler",
    },
  ],
  faq: [
    {
      question: "Can you schedule Instagram Stories in the app?",
      answer: "No. The Instagram app schedules posts and Reels only. Use Meta Business Suite on desktop for Stories.",
    },
    {
      question: "Can I add a link to a scheduled Story?",
      answer: "Yes. In Business Suite's story editor, click Add link before you schedule.",
    },
    {
      question: "Where do I see scheduled Stories?",
      answer: "In Meta Business Suite: Content → Stories → Scheduled.",
    },
    {
      question: "Do I need a business account?",
      answer:
        "You need full control or content permission on the account in Business Suite, and the API route needs a professional (business or creator) account.",
    },
  ],
  relatedPaths: [
    { href: "/features/instagram-scheduler", label: "Instagram scheduler" },
    { href: "/free-tools/post-preview/instagram", label: "Instagram post preview" },
    { href: "/free-tools/image-resizer", label: "Image resizer" },
  ],
  relatedSlugs: ["how-to-schedule-instagram-posts", "how-to-automate-instagram-posts", "how-to-see-scheduled-posts-on-facebook"],
};
