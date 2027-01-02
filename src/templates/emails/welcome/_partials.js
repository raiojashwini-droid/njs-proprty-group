import { getLogoUrl, renderEmailLogoHtml } from '../../../utils/emailLogo.js';
import { getCompanyConfig } from '../../../config/companyConfig.js';

const escapeHtml = (v = '') =>
  String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

/** Centred logo, then the survey name and property taken from a subject such as "Your RICS ... | 1 High Street". */
function renderWelcomeHeaderHtml(subject = '', companyName = 'NJS Property Group') {
  const [heading, ...rest] = String(subject || '').split('|').map((part) => part.trim());
  const property = rest.filter(Boolean).join(' | ');
  const showProperty = property && property.toLowerCase() !== 'your enquiry';
  // The artwork in njs-official-logo.png sits left of centre, with blank space on its right; pad the left to match
  const logoPadding = (getLogoUrl() || '').includes('njs-official-logo.png') ? 83 : 0;
  return `
    <div style="padding: 24px 20px 16px; background: #ffffff; text-align: center;">
      <div style="display: inline-block; padding-left: ${logoPadding}px;">
        ${renderEmailLogoHtml({ width: 200, height: 66, companyName })}
      </div>
    </div>
    <div style="background: #0B1F4D; padding: 22px 20px; text-align: center;">
      <div style="color: #ffffff; font-size: 20px; line-height: 1.35; font-weight: 800;">${escapeHtml(heading || companyName)}</div>
      ${showProperty ? `<div style="color: #dbeafe; font-size: 14px; line-height: 1.5; margin-top: 6px;">${escapeHtml(property)}</div>` : ''}
      <div style="color: #bfdbfe; font-size: 12px; margin-top: 8px;">RICS Regulated Surveyors &bull; Independent Property Specialists</div>
    </div>
  `;
}

/**
 * Restyles plain template markup (section headings, step titles, paragraphs, lists) without touching the wording,
 * so templates edited in Admin get the same layout.
 */
function styleWelcomeBodyHtml(bodyHtml = '') {
  return String(bodyHtml)
    .replace(/<h3[^>]*>/gi, '<h3 style="color: #0B1F4D; font-size: 17px; line-height: 1.35; font-weight: 800; margin: 28px 0 12px; padding-top: 22px; border-top: 1px solid #e2e8f0;">')
    .replace(/<p[^>]*>(?=\s*<strong>[^<]*:<\/strong>\s*<\/p>)/gi, '<p style="margin: 18px 0 4px; color: #0B1F4D;">')
    .replace(/<p>/gi, '<p style="margin: 0 0 14px;">')
    .replace(/<li>/gi, '<li style="margin: 0 0 8px;">');
}

/** The complete welcome email around a rendered template body. */
export async function renderWelcomeShellHtml({ subject = '', bodyHtml = '' }) {
  return `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 620px; margin: 0 auto; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px; overflow: hidden;">
      ${renderWelcomeHeaderHtml(subject)}
      <div style="padding: 26px 22px; color: #334155; font-size: 15px; line-height: 1.65;">
        ${styleWelcomeBodyHtml(bodyHtml)}
        ${await renderSignatureBlockHtml()}
        ${renderWelcomeFooterLogosHtml()}
      </div>
    </div>
  `;
}

export function renderActivationBlockHtml({ isActive = false, activationUrl = '', portalDescriptionHtml = '', hideButton = false }) {
  if (isActive) {
    return `<p style="margin: 14px 0;">Your client portal account is already active — please log in to your secure client portal below.</p>`;
  }
  if (hideButton) {
    return portalDescriptionHtml || '';
  }
  const safeUrl = escapeHtml(activationUrl || '#');
  return `
    <div style="text-align: center; margin: 22px 0 16px;">
      <a href="${safeUrl}" style="background: #2563EB; color: #ffffff; padding: 13px 28px; border-radius: 8px; font-weight: 700; text-decoration: none; display: inline-block; font-size: 13.5px; letter-spacing: 0.4px; text-transform: uppercase;">Activate Customer Account</a>
    </div>
    ${portalDescriptionHtml}
  `;
}

  export function renderLoginToBookButtonHtml(loginUrl = '', { isActive = false, activationUrl = '' } = {}) {
    const targetUrl = !isActive && activationUrl ? activationUrl : loginUrl || '#';
    const safeUrl = escapeHtml(targetUrl);
    return `
    <div style="text-align: center; margin: 24px 0;">
      <a href="${safeUrl}" style="background: #0B1F4D; color: #ffffff; padding: 13px 30px; border-radius: 8px; font-weight: 700; text-decoration: none; display: inline-block; font-size: 13.5px; letter-spacing: 0.4px; text-transform: uppercase;">ACCESS CLIENT PORTAL</a>
    </div>
  `;
  }

  async function renderSignatureBlockHtml() {
    const company = await getCompanyConfig();
    const phoneDisplay = String(company.phoneMain || '').trim();
    const emailDisplay = String(company.emailInfo || '').trim();
    return `
    <div style="margin-top: 26px; padding-top: 20px; border-top: 1px solid #e2e8f0; font-size: 13.5px; line-height: 1.55; color: #1e293b;">
      <p style="margin: 0 0 10px; font-style: italic;">Kind Regards,</p>
      <p style="margin: 0; font-weight: 800; color: #0B1F4D;">NATASHA SHERGILL (AssocRICS, LLB Hons, MEWI, MCIOB, MRPSA)</p>
      <p style="margin: 2px 0; font-style: italic; color: #475569; font-weight: 600;">COMPANY DIRECTOR</p>
      <p style="margin: 2px 0; color: #334155;">NJS PROPERTY GROUP, ${escapeHtml(company.displayAddress || 'The Belmont, Belmont Road, Uxbridge, UB8 1HE')}</p>
      ${phoneDisplay ? `<p style="margin: 2px 0; color: #334155;">${escapeHtml(phoneDisplay)}</p>` : ''}
      ${emailDisplay ? `<p style="margin: 2px 0;"><a href="mailto:${escapeHtml(emailDisplay)}" style="color: #0B1F4D; text-decoration: none;">${escapeHtml(emailDisplay)}</a></p>` : ''}
    </div>
  `;
  }

  /**
   * Logos wrap onto a second row on phones; a fixed four-column table made the whole email wider than the screen.
   * Renders footer accreditation logos present in the repo (CIOB, RICS Regulated, RPSA, Expert Witness Institute).
   */
  function renderWelcomeFooterLogosHtml() {
    const logoUrl = getLogoUrl();
    if (!logoUrl) return '';
    let origin = '';
    try {
      origin = new URL(logoUrl).origin;
    } catch {
      return '';
    }

    const logos = [
      { file: 'ciob-logo.png', alt: 'CIOB — The Chartered Institute of Building', width: 120, height: 48 },
      { file: 'rics-regulated-logo.jpeg', alt: 'Regulated by RICS', width: 110, height: 52 },
      { file: 'rpsa-logo.png', alt: 'RPSA — Residential Property Surveyors Association', width: 120, height: 48 },
      { file: 'ewi-logo.jpg', alt: 'Expert Witness Institute — Full Member', width: 135, height: 42 },
    ];

    const cells = logos
      .map(
        (l) => `
        <span style="display: inline-block; margin: 8px 10px; vertical-align: middle;">
          <img src="${escapeHtml(`${origin}/images/${l.file}`)}" alt="${escapeHtml(l.alt)}" width="${l.width}" height="${l.height}" style="width: ${l.width}px; height: ${l.height}px; object-fit: contain; display: block; border: 0;" />
        </span>`
      )
      .join('');

    return `
    <div style="margin-top: 20px; padding-top: 14px; border-top: 1px solid #e2e8f0; text-align: center;">
      ${cells}
    </div>
  `;
  }
