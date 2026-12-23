import { legal } from "../config";
import { PageHeader, Section, TemplateNotice } from "../components/Layout";

const L = legal;

export function Terms() {
  return (
    <>
      <PageHeader title="Terms of Service" lead={`Effective ${L.EFFECTIVE_DATE}`} />
      <Section>
        <TemplateNotice />
        <div className="prose">
          <h2>1. Parties</h2>
          <p>These terms are between {L.COMPANY_NAME}, {L.COMPANY_ADDRESS} (registration {L.COMPANY_REGISTRATION}) and the organization that creates an account.</p>
          <h2>2. The service</h2>
          <p>AURA AI provides software to plan, create, check, publish and measure marketing content. Features may be marked pre-release; availability is described on the product page.</p>
          <h2>3. Accounts and organizations</h2>
          <p>You are responsible for your organization's members, credentials and the content you approve for publication.</p>
          <h2>4. Your content and data</h2>
          <p>You keep ownership of your content and data. You grant only the rights needed to operate the service. Data export and deletion are described in the privacy policy.</p>
          <h2>5. Third-party services</h2>
          <p>Publishing and AI features rely on third-party platforms. You must comply with their terms and use official authentication only.</p>
          <h2>6. Fees</h2>
          <p>Fees, trials, grace periods and cancellation are described in the plan you select. [Complete with reviewed commercial terms.]</p>
          <h2>7. Warranty and liability</h2>
          <p>[Insert reviewed disclaimers and limits of liability.]</p>
          <h2>8. Governing law</h2>
          <p>{L.GOVERNING_LAW}</p>
        </div>
      </Section>
    </>
  );
}

export function Privacy() {
  return (
    <>
      <PageHeader title="Privacy Policy" lead={`Effective ${L.EFFECTIVE_DATE}`} />
      <Section>
        <TemplateNotice />
        <div className="prose">
          <h2>1. Controller</h2>
          <p>{L.COMPANY_NAME}, {L.COMPANY_ADDRESS}. Privacy contact: {L.PRIVACY_CONTACT}.</p>
          <h2>2. This website</h2>
          <p>This website sets no cookies. If the operator enables it, the cookieless AURA analytics script records page views without cookies or cross-site identifiers. [Confirm the exact configuration of your deployment.]</p>
          <h2>3. Newsletter</h2>
          <p>If a signup form is shown, we collect your email address only after you tick a consent box, send one confirmation email (double opt-in) and subscribe you only when you click the link. Each email carries a one-click unsubscribe, and unsubscribed addresses are kept on a suppression list so you are not emailed again. We store the consent text version and time.</p>
          <h2>4. The service</h2>
          <p>Customer data is isolated by organization. Describe categories of data, purposes, legal bases, retention, processors, international transfers and subprocessors here. [Complete after review.]</p>
          <h2>5. Your rights</h2>
          <p>Describe access, correction, export, erasure and objection rights and how to exercise them. [Complete after review.]</p>
        </div>
      </Section>
    </>
  );
}

export function AcceptableUse() {
  return (
    <>
      <PageHeader title="Acceptable Use Policy" lead={`Effective ${L.EFFECTIVE_DATE}`} />
      <Section>
        <TemplateNotice />
        <div className="prose">
          <p>When using the service operated by {L.COMPANY_NAME}, you agree not to:</p>
          <ul>
            <li>Send email to people who have not consented, or ignore unsubscribe and suppression.</li>
            <li>Publish fake reviews, testimonials, followers or engagement, or deceptive claims.</li>
            <li>Spam, harass or evade the rules of any channel you publish to.</li>
            <li>Automate access with browser cookies or credentials that are not issued through an official API.</li>
            <li>Upload malware, unlawful content or content you have no right to use.</li>
            <li>Attempt to access another organization's data or disrupt the service.</li>
          </ul>
          <p>[Add enforcement, suspension and appeal procedures after legal review.]</p>
        </div>
      </Section>
    </>
  );
}
