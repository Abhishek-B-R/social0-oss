import type { BlogPost } from "../blog-types";

export const howToSeeScheduledPostsOnLinkedin: BlogPost = {
  slug: "how-to-see-scheduled-posts-on-linkedin",
  category: "Platform specs",
  metaTitle: "How to See Scheduled Posts on LinkedIn (Profile and Page)",
  metaDescription:
    "Find your scheduled LinkedIn posts on desktop or the app, for your profile or a company Page, then edit, reschedule or delete them. Steps from LinkedIn's help pages.",
  keywords: [
    "how to see scheduled posts on linkedin",
    "how to view scheduled posts on linkedin",
    "where are scheduled posts on linkedin",
    "find scheduled posts linkedin",
    "linkedin scheduled posts",
    "edit scheduled post linkedin",
    "delete scheduled post linkedin",
  ],
  title: "How to see scheduled posts on LinkedIn",
  excerpt:
    "LinkedIn hides scheduled posts behind the clock icon in the post box, not on your profile. Here is where to find them on desktop and in the app, for your profile and for company Pages, and what you can change once they're there.",
  datePublished: "2026-12-02",
  readingMinutes: 4,
  body: [
    {
      type: "paragraph",
      text: "**Short answer:** click **Start a post**, click the **clock icon**, then **View all scheduled posts**. Scheduled posts never show on your profile or in your activity until they go live, which is why they feel lost.",
    },
    {
      type: "heading",
      text: "On desktop, for your profile",
    },
    {
      type: "list",
      ordered: true,
      items: [
        "On linkedin.com, click **Start a post** at the top of your feed.",
        "Click the **clock icon** next to the Post button.",
        "Click **View all scheduled posts**. The list shows every post waiting to go out, with its date and time.",
      ],
    },
    {
      type: "paragraph",
      text: "From the list, click the **More** icon on a post to **Modify schedule** or **Edit post**, or click the **Delete** icon to remove it.",
    },
    {
      type: "heading",
      text: "In the LinkedIn app",
    },
    {
      type: "list",
      ordered: true,
      items: [
        "Tap **Post** in the bottom bar.",
        "Tap the **clock icon** at the top right of the composer.",
        "Tap **View all**. Use the **More** icon on a post to modify the schedule or edit it.",
      ],
    },
    {
      type: "heading",
      text: "For a company Page",
    },
    {
      type: "paragraph",
      text: "Page posts live in the Page, not in your personal list. You need to be a **super admin** or **content admin**.",
    },
    {
      type: "list",
      ordered: true,
      items: [
        "Open your Page's **admin view** and go to **Page posts**.",
        "Click **Start a post**, then the schedule (clock) icon.",
        "Click **View all scheduled posts**. In the app: Dashboard → Page posts → Post → schedule icon → **View all**.",
      ],
    },
    {
      type: "callout",
      title: "Profile and Page rules differ",
      text: "Profile posts can be scheduled 10 minutes to 3 months ahead; Page posts 1 hour to 3 months. On a Page you can reschedule or delete a scheduled post; to change its text, delete it and schedule it again.",
    },
    {
      type: "heading",
      text: "Why a scheduled post is missing",
    },
    {
      type: "list",
      items: [
        "**You're looking in the wrong place.** Profile posts and Page posts are in separate lists. Check the Page's admin view.",
        "**It already published.** Once it goes live it leaves the list and appears in your activity.",
        "**You scheduled it somewhere else.** Posts scheduled in a third-party tool stay in that tool's calendar; LinkedIn's list only shows posts scheduled in LinkedIn.",
        "**It's a post type LinkedIn can't schedule.** Events and jobs can't be scheduled, and Pages also can't schedule polls, reshares or multi-photo posts.",
      ],
    },
    {
      type: "heading",
      text: "See LinkedIn next to your other networks",
    },
    {
      type: "paragraph",
      text: "LinkedIn's list only covers LinkedIn. If you also post to X, Instagram or Threads, a scheduler with one calendar saves you checking four apps. Social0 shows every scheduled post across 9 networks in one [calendar](/tools/calendar).",
    },
    {
      type: "cta",
      text: "Schedule LinkedIn and 8 other networks from one calendar. Free for 3 accounts.",
      href: "/features/linkedin-scheduler",
      label: "Try the LinkedIn scheduler",
    },
  ],
  faq: [
    {
      question: "Where do I find scheduled posts on LinkedIn?",
      answer:
        "Click Start a post, then the clock icon, then View all scheduled posts. In the app, tap Post, the clock icon, then View all.",
    },
    {
      question: "Can I edit a scheduled LinkedIn post?",
      answer:
        "On your profile, yes: open the list, click More and choose Edit post or Modify schedule. On a company Page you can reschedule or delete it; to change the text, delete and schedule it again.",
    },
    {
      question: "Why can't I see my scheduled post on my profile?",
      answer:
        "Scheduled posts stay hidden until they publish. They only appear in the scheduled list under the clock icon.",
    },
    {
      question: "How far ahead can I schedule on LinkedIn?",
      answer: "Up to 3 months. The minimum is 10 minutes for profiles and 1 hour for company Pages.",
    },
  ],
  relatedPaths: [
    { href: "/features/linkedin-scheduler", label: "LinkedIn scheduler" },
    { href: "/free-tools/post-preview/linkedin", label: "LinkedIn post preview" },
    { href: "/tools/calendar", label: "Social media calendar" },
  ],
  relatedSlugs: ["how-to-schedule-linkedin-posts", "linkedin-algorithm-guide", "how-to-see-scheduled-posts-on-facebook"],
};
