/**
 * Words to open a session's prompt box with, left by the page that sends the
 * person there ("New skill" opens the skills chat mid-sentence). Never sent:
 * the chat takes it once, and only into an empty box.
 */

const key = (sessionHash: string) => `ucch:composer-starter:${sessionHash}`

export function leaveStarter(sessionHash: string, text: string): void {
  try {
    sessionStorage.setItem(key(sessionHash), text)
  } catch {
    // Storage refused: the box simply opens empty.
  }
}

export function takeStarter(sessionHash: string): string | null {
  try {
    const text = sessionStorage.getItem(key(sessionHash))
    if (text !== null) sessionStorage.removeItem(key(sessionHash))
    return text
  } catch {
    return null
  }
}
