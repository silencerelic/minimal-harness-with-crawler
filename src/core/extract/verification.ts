/** Titles that identify a bot-check or login interstitial instead of content. */
const VERIFICATION_TITLE =
  /^(?:验证码|安全验证|人机验证|安全限制|just a moment\.{0,3}|attention required!?|access denied|forbidden)$/i

/** Body fragments that only appear on bot-check or verification interstitials. */
const VERIFICATION_TEXT_MARKERS = [
  '完成验证后即可继续访问',
  '请点击下方验证按钮进行验证',
  '拖动下方滑块完成拼图',
  'please complete the security check',
  'verify you are human',
  'enable javascript and cookies to continue',
  'unusual traffic from your computer network',
] as const

/** Match a login interstitial using both its heading and the surrounding form. */
export function loginPageReason(title: string, text: string): string | undefined {
  const heading = title.trim()
  const intro = text.trim().slice(0, 2_000)
  if (/^(?:scan to log in|log in|sign in|登录|请登录|扫码登录)[.!。]?$/i.test(intro)
    || /^(?:scan to log in|log in|sign in|登录|请登录|扫码登录)\s*(?:\n|$)/i.test(intro)
      && /(?:password|send code|sign up|扫码|验证码|密码|同意.{0,12}协议)/i.test(intro)
    || /^(?:log in|sign in|登录|用户登录)$/i.test(heading)
      && /(?:password|send code|验证码|密码)/i.test(intro)) {
    return 'Login page is shown instead of the requested content'
  }
  return undefined
}

/**
 * Detect a bot-check, captcha, or login interstitial.
 * @param title - extracted page title.
 * @param text - extracted body text.
 * @returns a human-readable reason, or undefined for normal content.
 */
export function verificationPageReason(title: string, text: string): string | undefined {
  const normalizedTitle = title.trim()
  if (VERIFICATION_TITLE.test(normalizedTitle)) {
    return `Verification page: "${normalizedTitle}"`
  }
  const head = text.slice(0, 2_000).toLowerCase()
  const marker = VERIFICATION_TEXT_MARKERS.find((candidate) => head.includes(candidate))
  if (marker !== undefined) {
    return `Verification page marker: "${marker}"`
  }
  return undefined
}
