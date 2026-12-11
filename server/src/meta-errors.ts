/**
 * Meta's error codes in words a shop owner can act on. Codes not listed here show Meta's own text.
 * Sources: Meta's Cloud API error-code reference. Where the cause is ours to fix, the sentence says what to do.
 */
const PLAIN: Record<string, string> = {
  '4': 'WhatsApp is asking this number to slow down. Triple Tick will try again shortly.',
  '80007': 'WhatsApp is asking this number to slow down. Triple Tick will try again shortly.',
  '130429': 'Too many messages at once for this number. Triple Tick will try again shortly.',
  '131056': 'Too many messages to this one customer in a short time. Try again in a little while.',
  '131048': 'WhatsApp blocked this message because too many recent messages looked like spam. Wait before sending more.',
  '131049': 'WhatsApp chose not to deliver this marketing message to keep the experience healthy for the customer. It is not your fault, and sending it again will not help.',
  '131026': 'The message could not be delivered. The customer may not have WhatsApp, or may not have accepted its latest terms.',
  '131047': 'It has been more than 24 hours since the customer last wrote. Send an approved template instead.',
  '131042': 'WhatsApp could not charge your payment method. Fix the payment method for your WhatsApp Business Account in Meta Business Manager. Sending resumes once it is fixed.',
  '131031': 'Your WhatsApp Business Account is locked or restricted. Check the Account quality page in Meta Business Manager.',
  '368': 'WhatsApp restricted your account for breaking a platform policy. Check your Account quality page in Meta Business Manager.',
  '190': 'Your WhatsApp access token has expired or was revoked. Make a new one in Meta and paste it into Settings, Channels.',
  '133010': 'This phone number is not registered with WhatsApp Business yet. Finish registering it in Meta.',
  '132001': 'That template does not exist in this language on WhatsApp. Sync your templates and try again.',
  '132000': 'The template has a different number of values than WhatsApp expects. Open the template and check its placeholders.',
  '132012': 'A template value is in the wrong format. Open the template and check its placeholders.',
  '132015': 'WhatsApp paused this template because of low quality. Edit it in Meta, or use another one.',
  '132016': 'WhatsApp disabled this template. Use another one.',
  network: 'Could not reach WhatsApp. Check that this server is online. Nothing was sent.',
};

/** Codes that mean the whole number is in trouble, not one message. These raise the red banner. */
export const ALERT_CODES = new Set(['190', '131031', '368', '131042']);

export function plainError(code: unknown, metaText: string): string {
  return (code != null && PLAIN[String(code)]) || metaText;
}
