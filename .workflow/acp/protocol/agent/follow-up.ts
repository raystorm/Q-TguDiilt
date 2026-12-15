/**
 * The follow-up of "Reject and ask why": the one prompt the service sends, in the same session, after a
 * turn in which the user rejected a call and asked why. The user types nothing. The agent says exactly
 * what it asked to do, and why, and asks again.
 */

/** How many follow-ups go in a row. After that a request no longer offers "Reject and ask why". */
export const MAX_FOLLOW_UPS = 3;

/**
 * The prompt for the calls the user rejected with "Reject and ask why". The titles are the ones the
 * service made of the calls (cleaned and cut), each in a code span, once, in the order asked. It is one
 * paragraph, so a title adds neither a line nor a command of its own. It asks for the action itself,
 * because an ask can reach the user with no command, file or diff shown.
 */
export function followUpPrompt(titles: string[]): string {
   const spans = [...new Set(titles)].map(title => `\`${title}\``);
   if (1 === spans.length) {
      return `You asked for approval of ${spans[0]} and the user rejected it. `
         + 'Say exactly what you asked to do (the command, or the file and the change) and why, '
         + 'then ask again.';
   }
   const listed = `${spans.slice(0, -1).join(', ')} and ${spans[spans.length - 1]}`;
   return `You asked for approval of ${listed}, and the user rejected each of them. `
      + 'For each, say exactly what you asked to do (the command, or the file and the change) and why, '
      + 'then ask again.';
}
