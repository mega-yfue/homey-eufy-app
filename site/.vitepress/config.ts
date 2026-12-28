import { defineConfig } from "vitepress";

/**
 * The user-facing help site for the Homey app: what it does, how it works, and the questions people
 * ask on the community forum. It is NOT the design record (`docs/`) and not the SDK's developer guide.
 *
 * GitHub Pages serves a project site under /<repo>/, so the base defaults to that. Override with
 * SITE_BASE for a custom domain or a root host (`SITE_BASE=/`).
 */
const base = process.env.SITE_BASE ?? "/homey-eufy-app/";

const repo = "https://github.com/mega-yfue/homey-eufy-app";

export default defineConfig({
  title: "Anker Eufy for Homey",
  description: "Help, explanation and answers for the Anker Eufy app on Homey. Independent and unofficial.",
  base,
  head: [["link", { rel: "icon", type: "image/svg+xml", href: `${base}logo.svg` }]],
  srcExclude: ["**/README.md", "node_modules/**"],
  cleanUrls: true,
  lastUpdated: true,
  ignoreDeadLinks: false,
  themeConfig: {
    logo: { src: "/homey-eufy.svg", alt: "" },
    outline: [2, 3],
    search: { provider: "local" },
    nav: [
      { text: "Get started", link: "/getting-started" },
      { text: "How it works", link: "/how-it-works" },
      { text: "FAQ", link: "/faq" },
      { text: "Troubleshooting", link: "/troubleshooting" },
    ],
    sidebar: [
      {
        text: "Start here",
        items: [
          { text: "Get started", link: "/getting-started" },
          { text: "Supported devices", link: "/supported-devices" },
          { text: "Moving from the old apps", link: "/migration" },
          { text: "Migration script", link: "/migration-script" },
        ],
      },
      {
        text: "How it works",
        items: [
          { text: "The big picture", link: "/how-it-works" },
          { text: "Detections & Flows", link: "/detections" },
          { text: "Images & live video", link: "/video" },
          { text: "Video on your own dashboard", link: "/external-dashboards" },
          { text: "Pro, Self-Hosted & Cloud", link: "/pro-vs-cloud" },
        ],
      },
      {
        text: "Help",
        items: [
          { text: "FAQ", link: "/faq" },
          { text: "Troubleshooting", link: "/troubleshooting" },
        ],
      },
    ],
    socialLinks: [{ icon: "github", link: repo }],
    editLink: { pattern: `${repo}/edit/main/site/:path`, text: "Suggest a change to this page" },
    footer: {
      message:
        "Independent and unofficial. Not affiliated with, endorsed by, or sponsored by Anker Innovations or eufy.",
    },
  },
});
