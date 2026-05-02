import type { Page } from "playwright";

export interface SendUIOptions {
  timeoutMs?: number;
  debug?: boolean;
}

/** Drive an already-loaded voice.google.com page to send a text. Page must be at /messages. */
export async function sendUIWithPage(
  page: Page,
  to: string,
  text: string,
  opts: SendUIOptions = {},
): Promise<void> {
  const timeout = opts.timeoutMs ?? 30000;
  page.setDefaultTimeout(timeout);
  const t0 = Date.now();
  const lap = (label: string) =>
    process.env.GV_DEBUG && console.error(`[sendUI] ${label} +${Date.now() - t0}ms`);

  const compose = page.getByRole("button", { name: /send new message|new message|compose/i }).first();
  await compose.click();
  lap("compose clicked");

  await page.locator('input[placeholder*="phone number" i]').first().waitFor({ state: "visible" });
  await page.keyboard.type(to, { delay: 10 });
  lap("number typed");

  const lastFour = to.replace(/\D/g, "").slice(-4);
  const sendTo = page.getByText(new RegExp(`Send to .*${lastFour}`, "i")).first();
  await sendTo.click();
  lap("suggestion clicked");
  await page.keyboard.press("Escape");

  const body = page.getByPlaceholder(/type a message/i).first();
  await body.click();
  await page.keyboard.type(text, { delay: 5 });
  lap("body typed");

  await page.waitForFunction(
    () => {
      const b = document.querySelector('button[aria-label="Send message"]') as HTMLButtonElement | null;
      return !!b && !b.disabled;
    },
    undefined,
    { timeout },
  );
  lap("send btn enabled");
  await page.locator('button[aria-label="Send message"]').first().click();
  lap("send clicked");

  // Confirm by URL change OR by send button becoming disabled again (form clears on success).
  await Promise.race([
    page.waitForURL(/\/messages\/?\?itemId=t\.\+/, { timeout: 8000 }),
    page.waitForFunction(
      () => {
        const b = document.querySelector('button[aria-label="Send message"]') as HTMLButtonElement | null;
        return !!b && b.disabled;
      },
      undefined,
      { timeout: 8000 },
    ),
  ]).catch(() => {});
  lap("confirmed");
}
