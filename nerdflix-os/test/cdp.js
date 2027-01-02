// Runs JavaScript in the page that the emulated device shows, and prints the result:  node cdp.js 'EXPRESSION'
const { chromium } = require("playwright");
(async () => {
  const browser = await chromium.connectOverCDP("http://127.0.0.1:9222");
  const pages = browser.contexts()[0].pages().filter(page => /^http/.test(page.url()));
  const page = pages[0];
  if (!page) throw Error("no page open");
  page.setDefaultTimeout(30000);
  console.log(await eval(`(async () => (${process.argv[2]}))()`));
  process.exit(0);
})().catch(error => { console.error(error.message); process.exit(1); });
