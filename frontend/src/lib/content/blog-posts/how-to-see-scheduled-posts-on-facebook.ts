import type { BlogPost } from "../blog-types";

export const howToSeeScheduledPostsOnFacebook: BlogPost = {
  slug: "how-to-see-scheduled-posts-on-facebook",
  category: "Platform specs",
  metaTitle: "How to See Scheduled Posts on Facebook (Meta Business Suite)",
  metaDescription:
    "Find scheduled Facebook Page posts in Meta Business Suite's Planner or Content tab, then edit, reschedule, move to drafts or delete them. Steps from Meta's help pages.",
  keywords: [
    "how to see scheduled posts on facebook",
    "how to view scheduled posts on facebook",
    "where are scheduled posts on facebook",
    "facebook scheduled posts",
    "find scheduled posts facebook page",
    "edit scheduled post facebook",
    "reschedule facebook post",
  ],
  title: "How to see scheduled posts on Facebook",
  excerpt:
    "Scheduled Facebook Page posts live in Meta Business Suite, not on the Page itself. Here is where to find them, what you can change, and why one might be missing.",
  datePublished: "2026-12-02",
  readingMinutes: 4,
  body: [
    {
      type: "paragraph",
      text: "**Short answer:** open **Meta Business Suite** and go to **Content → Posts & reels → Scheduled**, or open the **Planner** tab to see them on a calendar. Scheduled posts don't appear on your Page until they publish.",
    },
    {
      type: "heading",
      text: "From the Content tab",
    },
    {
      type: "list",
      ordered: true,
      items: [
        "Go to Meta Business Suite (business.facebook.com) and pick your Page.",
        "Click **Content** in the left menu.",
        "Open **Posts & reels**, then the **Scheduled** tab. Each post shows its publish time.",
      ],
    },
    {
      type: "heading",
      text: "From the Planner (calendar view)",
    },
    {
      type: "list",
      ordered: true,
      items: [
        "From your Page, click **Meta Business Suite** in the left menu.",
        "Click **Planner**. Switch between **Week** and **Month** at the top left.",
        "Click a post on the calendar, then **Options**.",
      ],
    },
    {
      type: "paragraph",
      text: "**Options** gives you five actions, per Meta's help page:",
    },
    {
      type: "table",
      columns: ["Action", "What it does"],
      rows: [
        ["Edit post", "Change the text, media, link or location"],
        ["Duplicate post", "Copy it as a new post"],
        ["Reschedule post", "Pick a new date and time"],
        ["Move to drafts", "Cancel the publish time and keep it as a draft"],
        ["Delete post", "Remove it"],
      ],
    },
    {
      type: "heading",
      text: "Scheduled Stories and Instagram posts",
    },
    {
      type: "paragraph",
      text: "Stories have their own list: **Content → Stories → Scheduled**. If your Instagram account is linked to Business Suite, its scheduled posts sit in the same Planner, next to your Facebook ones.",
    },
    {
      type: "callout",
      title: "The scheduling window",
      text: "Meta's help page says Page posts can be scheduled between 20 minutes and 29 days ahead. Times follow your current time zone.",
    },
    {
      type: "heading",
      text: "Why a scheduled post is missing",
    },
    {
      type: "list",
      items: [
        "**Wrong Page or account selected** at the top of Business Suite.",
        "**It already published** and moved to Published.",
        "**It failed to publish.** Check the post's status in Content and publish it by hand.",
        "**You don't have the right access.** Scheduled posts need Facebook or Task access to the Page.",
        "**It was scheduled in another tool.** Third-party schedulers keep posts in their own queue until publish time.",
      ],
    },
    {
      type: "paragraph",
      text: "Business Suite covers Facebook and Instagram. If you also post to LinkedIn, X, TikTok or Threads, Social0 puts every network's scheduled posts on one [calendar](/tools/calendar), free for 3 accounts.",
    },
    {
      type: "cta",
      text: "Schedule Facebook with LinkedIn, X, TikTok and 5 more networks.",
      href: "/features/facebook-scheduler",
      label: "Try the Facebook scheduler",
    },
  ],
  faq: [
    {
      question: "Where are scheduled posts on Facebook?",
      answer:
        "In Meta Business Suite: Content → Posts & reels → Scheduled, or the Planner tab for a calendar view.",
    },
    {
      question: "Can I edit a scheduled Facebook post?",
      answer:
        "Yes. In Planner, click the post, then Options → Edit post. You can also reschedule, duplicate, move it to drafts or delete it.",
    },
    {
      question: "How far ahead can I schedule a Facebook post?",
      answer: "Between 20 minutes and 29 days, according to Meta's help page for Pages.",
    },
    {
      question: "Why don't I see my scheduled post on my Page?",
      answer: "Scheduled posts stay hidden until they publish. Look in Business Suite's Scheduled list instead.",
    },
  ],
  relatedPaths: [
    { href: "/features/facebook-scheduler", label: "Facebook scheduler" },
    { href: "/free-tools/post-preview/facebook", label: "Facebook post preview" },
    { href: "/tools/calendar", label: "Social media calendar" },
  ],
  relatedSlugs: ["how-to-schedule-facebook-posts", "can-you-schedule-instagram-stories", "how-to-see-scheduled-posts-on-linkedin"],
};
