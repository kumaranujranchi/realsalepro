import React, { useState, useEffect } from 'react';
import { useNavigate, Link, useSearchParams } from 'react-router-dom';
import { useMutation } from '../lib/reactive';
import { api } from '../lib/api-endpoints';
import { useAuth } from '../contexts/AuthContext';
import { authService, whatsappHubService } from '../lib/services';
import {
  ArrowRight,
  ArrowLeft,
  Loader2,
  Check,
  CheckCircle2,
  AlertCircle,
  Eye,
  EyeOff,
  ShieldCheck,
  CreditCard,
  Zap,
  Mail,
  MessageSquare,
  RefreshCw,
} from 'lucide-react';
import { SEOHead } from '../components/seo/SEOHead';
import { recordLeadFormConsent } from '../lib/consentManager';
import '../styles/register.css';

export function RegisterCompanyPage() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { signIn } = useAuth();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [isAlreadyRegistered, setIsAlreadyRegistered] = useState(false);
  const [resendTimerWa, setResendTimerWa] = useState(0);
  const [resendTimerEmail, setResendTimerEmail] = useState(0);
  const [isResendingWa, setIsResendingWa] = useState(false);
  const [isResendingEmail, setIsResendingEmail] = useState(false);

  const registerTenantMutation = useMutation(api.tenants.register);

  const planName = searchParams.get('plan');
  const planAmount = searchParams.get('amount');

  const [formData, setFormData] = useState({
    companyName: '',
    companySlug: '',
    fullName: '',
    email: '',
    phone: '',
    password: '',
    confirmPassword: '',
    referralCode: searchParams.get('ref') || '',
  });

  const [verificationStep, setVerificationStep] = useState(false);
  const [agreedConsent, setAgreedConsent] = useState(false);
  const [whatsappOtp, setWhatsappOtp] = useState('');
  const [emailOtp, setEmailOtp] = useState('');
  const [generatedWhatsappOtp, setGeneratedWhatsappOtp] = useState<string | null>(null);
  const [generatedEmailOtp, setGeneratedEmailOtp] = useState<string | null>(null);

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const { name, value } = e.target;
    if (name === 'email') {
      setIsAlreadyRegistered(false);
      setError(null);
    }
    setFormData((prev) => ({
      ...prev,
      [name]: value,
      companySlug:
        name === 'companyName'
          ? value.toLowerCase().replace(/[^a-z0-9]/g, '-')
          : prev.companySlug,
    }));
  };

  useEffect(() => {
    let timer: NodeJS.Timeout;
    if (resendTimerWa > 0 || resendTimerEmail > 0) {
      timer = setInterval(() => {
        setResendTimerWa((prev) => (prev > 0 ? prev - 1 : 0));
        setResendTimerEmail((prev) => (prev > 0 ? prev - 1 : 0));
      }, 1000);
    }
    return () => clearInterval(timer);
  }, [resendTimerWa, resendTimerEmail]);

  const handleResendWhatsapp = async () => {
    if (resendTimerWa > 0 || isResendingWa) return;
    setIsResendingWa(true);
    setError(null);

    try {
      const cleanPhone = formData.phone.replace(/\D/g, '');
      let newWaOtp = Math.floor(100000 + Math.random() * 900000).toString();
      while (newWaOtp === generatedEmailOtp) {
        newWaOtp = Math.floor(100000 + Math.random() * 900000).toString();
      }
      setGeneratedWhatsappOtp(newWaOtp);

      const waRes = await whatsappHubService.sendOtp(cleanPhone, 'signup_verification', newWaOtp);
      if (!waRes?.success) {
        throw new Error(waRes?.error || 'Failed to dispatch WhatsApp OTP.');
      }

      setSuccess(`A fresh WhatsApp verification code was sent to ${formData.phone}.`);
      setResendTimerWa(30);
    } catch (err: any) {
      setError(err instanceof Error ? err.message : 'Failed to resend WhatsApp verification code');
    } finally {
      setIsResendingWa(false);
    }
  };

  const handleResendEmail = async () => {
    if (resendTimerEmail > 0 || isResendingEmail) return;
    setIsResendingEmail(true);
    setError(null);

    try {
      let newEmailOtp = Math.floor(100000 + Math.random() * 900000).toString();
      while (newEmailOtp === generatedWhatsappOtp) {
        newEmailOtp = Math.floor(100000 + Math.random() * 900000).toString();
      }
      setGeneratedEmailOtp(newEmailOtp);

      await authService.sendRegistrationOtp({
        email: formData.email.trim(),
        name: formData.fullName.trim(),
        otp: newEmailOtp,
      });

      setSuccess(`A fresh Email verification code was sent to ${formData.email}.`);
      setResendTimerEmail(30);
    } catch (err: any) {
      setError(err instanceof Error ? err.message : 'Failed to resend Email verification code');
    } finally {
      setIsResendingEmail(false);
    }
  };

  const handleSignup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (formData.password !== formData.confirmPassword) {
      setError('Passwords do not match');
      return;
    }

    if (formData.password.length < 6) {
      setError('Password must be at least 6 characters');
      return;
    }

    const cleanPhone = formData.phone.replace(/\D/g, '');
    if (!cleanPhone || cleanPhone.length < 10) {
      setError('Please enter a valid 10-digit mobile number with WhatsApp.');
      return;
    }

    if (!agreedConsent) {
      setError('Please check the consent box to agree to DPDP Act privacy terms and communications.');
      return;
    }

    setLoading(true);
    setError(null);
    setSuccess(null);
    setIsAlreadyRegistered(false);

    try {
      const checkResult = await authService.checkEmail(formData.email.trim());
      if (checkResult?.exists) {
        setIsAlreadyRegistered(true);
        setError('This email is already registered in our system. Please sign in to your existing account.');
        setLoading(false);
        return;
      }

      const newEmailOtp = Math.floor(100000 + Math.random() * 900000).toString();
      let newWaOtp = Math.floor(100000 + Math.random() * 900000).toString();
      while (newWaOtp === newEmailOtp) {
        newWaOtp = Math.floor(100000 + Math.random() * 900000).toString();
      }

      setGeneratedEmailOtp(newEmailOtp);
      setGeneratedWhatsappOtp(newWaOtp);

      const waRes = await whatsappHubService.sendOtp(cleanPhone, 'signup_verification', newWaOtp);
      if (!waRes?.success) {
        throw new Error(
          waRes?.error ||
            'Unable to deliver WhatsApp verification code to this mobile number. Please ensure the number is registered on WhatsApp.'
        );
      }

      await authService.sendRegistrationOtp({
        email: formData.email.trim(),
        name: formData.fullName.trim(),
        otp: newEmailOtp,
      });

      setVerificationStep(true);
      setResendTimerWa(30);
      setResendTimerEmail(30);
      setSuccess(
        `Two separate verification codes have been sent: one to WhatsApp (${formData.phone}) and another to Email (${formData.email}). Both are required.`
      );
    } catch (err: any) {
      if (err?.status === 409 || err?.message?.toLowerCase().includes('already registered')) {
        setIsAlreadyRegistered(true);
        setError('This email is already registered. Please sign in instead.');
      } else {
        setError(err instanceof Error ? err.message : 'Failed to send verification codes. Please check your details.');
      }
    } finally {
      setLoading(false);
    }
  };

  const verifyOtpAndRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError(null);

    const cleanWaInput = whatsappOtp.replace(/\D/g, '').trim();
    const cleanEmailInput = emailOtp.replace(/\D/g, '').trim();

    const isWaCorrect = cleanWaInput === generatedWhatsappOtp?.trim();
    const isEmailCorrect = cleanEmailInput === generatedEmailOtp?.trim();

    if (!isWaCorrect && !isEmailCorrect) {
      setError('Both WhatsApp and Email verification codes are incorrect. Please check the codes sent to your phone and email.');
      setLoading(false);
      return;
    }

    if (!isWaCorrect) {
      setError(`Invalid WhatsApp verification code. Please check your WhatsApp messages on ${formData.phone}.`);
      setLoading(false);
      return;
    }

    if (!isEmailCorrect) {
      setError(`Invalid Email verification code. Please check your inbox at ${formData.email}.`);
      setLoading(false);
      return;
    }

    try {
      await registerTenantMutation({
        company_name: formData.companyName,
        company_slug: formData.companySlug,
        user_full_name: formData.fullName,
        contact_email: formData.email,
        contact_phone: formData.phone,
        referral_code: formData.referralCode,
        userId: formData.email,
        password: formData.password,
      });

      await signIn(formData.email, formData.password);

      recordLeadFormConsent({
        identifier: formData.phone,
        name: formData.fullName,
        purpose: 'Tenant CRM Registration & Account Communications',
        noticeText:
          'I consent to the processing of my contact and business data under the DPDP Act, 2023, and agree to receiving account updates, CRM alerts, and communications via WhatsApp, SMS, and Email from RealSalePro.',
      }).catch((cErr) => console.warn('[DPDP] Consent log warning:', cErr));

      if (planName && planName !== 'Free' && planName !== 'Free Forever' && planAmount && parseInt(planAmount) > 0) {
        const referralParam = formData.referralCode ? `&referralCode=${encodeURIComponent(formData.referralCode)}` : '';
        navigate(`/pricing?checkout=true&plan=${encodeURIComponent(planName)}&amount=${planAmount}${referralParam}`);
      } else {
        navigate('/dashboard');
      }
    } catch (err: any) {
      setError(err instanceof Error ? err.message : 'Registration failed');
    } finally {
      setLoading(false);
    }
  };

  const isPaidPlan = !!(planName && planName !== 'Free' && planName !== 'Free Forever' && planAmount && parseInt(planAmount) > 0);
  const passwordMismatch =
    formData.confirmPassword.length > 0 && formData.password !== formData.confirmPassword;
  const refFromLink = !!searchParams.get('ref');

  // Hide the browser's page scrollbar only while /register is mounted.
  useEffect(() => {
    document.documentElement.classList.add('rr-page');
    return () => document.documentElement.classList.remove('rr-page');
  }, []);

  return (
    <>
      <SEOHead
        title="Create Your Free CRM Account | RealSalePro"
        description="Sign up for RealSalePro. 100% Free Forever for up to 1,000 property leads. No credit card required."
        canonicalUrl="https://realsalepro.com/register"
        noindex={true}
      />
      <div className="rr">
        <div className="rr__bg" aria-hidden="true">
          <div className="rr__grid" />
          <div className="rr__glow rr__glow--a" />
          <div className="rr__glow rr__glow--b" />
          <div className="rr__ring" />
          <div className="rr__noise" />
        </div>

        {/* ---------- Left: story ---------- */}
        <aside className="rr__story">
          <div className="rr__top">
            <Link to="/" className="rr__brand" aria-label="RealSalePro home">
              <img src="/assets/img/logo-light.png" alt="RealSalePro" width={176} height={34} />
            </Link>
            <Link to="/" className="rr__back">
              <ArrowLeft aria-hidden="true" />
              <span>Back to home</span>
            </Link>
          </div>

          <div className="rr__copy">
            <p className="rr__eyebrow">
              <span className="rr__dot" />
              100% free real-estate CRM
              <span className="rr__new">No card, ever</span>
            </p>
            <h1 className="rr__title">
              Turn every enquiry into a <em>booking</em>.
            </h1>
            <p className="rr__lede">
              Set up your workspace in under two minutes. Pull leads from Meta, Google,
              Magicbricks and WhatsApp into one calm pipeline. Free up to <strong>1,000 leads</strong>.
            </p>

            <ul className="rr__perks">
              {[
                'Auto-sync Meta, Google Ads, 99acres & WhatsApp leads',
                'Site visits, inventory & incentives in one tab',
                'Up to 5 users free. Upgrade only when you grow',
                'Free onboarding & Excel data migration',
              ].map((perk) => (
                <li key={perk}>
                  <span className="rr__tick"><Check aria-hidden="true" /></span>
                  {perk}
                </li>
              ))}
            </ul>

            <ul className="rr__facts">
              <li><b>₹0</b><span>Free forever plan</span></li>
              <li><b>1,000</b><span>Lead capacity</span></li>
              <li><b>4.8<i>★</i></b><span>1,056 reviews</span></li>
            </ul>
          </div>

          <div className="rr__proof rr__proof--story">
            <span className="rr__avatars" aria-hidden="true">
              <i style={{ '--av': 'linear-gradient(135deg,#34d399,#059669)' } as React.CSSProperties}>RS</i>
              <i style={{ '--av': 'linear-gradient(135deg,#f0c987,#c98b3c)' } as React.CSSProperties}>AK</i>
              <i style={{ '--av': 'linear-gradient(135deg,#8fb7ff,#3f6fd8)' } as React.CSSProperties}>NP</i>
              <i style={{ '--av': 'linear-gradient(135deg,#c0f08a,#79b131)' } as React.CSSProperties}>VJ</i>
            </span>
            <p>Trusted by <strong>10,000+ users</strong> and 50+ developer teams across India.</p>
          </div>
        </aside>

        {/* ---------- Right: form ---------- */}
        <main className="rr__panel">
          <div className="rr__card">
            <div className="rr__steps" aria-label="Signup progress">
              <span className={`rr__step ${verificationStep ? 'is-done' : 'is-active'}`}>
                <b>{verificationStep ? <Check aria-hidden="true" /> : '1'}</b>
                <span>Your details</span>
              </span>
              <span className="rr__stepline" />
              <span className={`rr__step ${verificationStep ? 'is-active' : ''}`}>
                <b>2</b>
                <span>Verify</span>
              </span>
            </div>

            <h2 className="rr__heading">
              {verificationStep ? 'Verify WhatsApp & Email' : 'Create your free account'}
            </h2>
            <p className="rr__sub">
              {verificationStep ? (
                <>
                  Enter the two separate codes sent to <strong>{formData.phone}</strong> and{' '}
                  <strong>{formData.email}</strong>.
                </>
              ) : (
                'Start managing your real estate leads today.'
              )}
            </p>

            {isPaidPlan && (
              <div className="rr__plan">
                <span>Selected plan: <b>{planName}</b></span>
                <span>₹{Number(planAmount).toLocaleString('en-IN')}</span>
              </div>
            )}

            {!verificationStep ? (
              /* Step 1: Registration form */
              <form className="rr__form" onSubmit={handleSignup}>
                <div className="rr__row">
                  <Field label="Company name" htmlFor="rr-company">
                    <input
                      id="rr-company"
                      className="rr__input"
                      name="companyName"
                      value={formData.companyName}
                      onChange={handleInputChange}
                      required
                      autoComplete="organization"
                      placeholder="Acme Realty"
                    />
                  </Field>
                  <Field label="Your name" htmlFor="rr-name">
                    <input
                      id="rr-name"
                      className="rr__input"
                      name="fullName"
                      value={formData.fullName}
                      onChange={handleInputChange}
                      required
                      autoComplete="name"
                      placeholder="Rahul Sharma"
                    />
                  </Field>
                </div>

                <div className="rr__row">
                  <Field label="Work email" htmlFor="rr-email">
                    <input
                      id="rr-email"
                      className="rr__input"
                      name="email"
                      type="email"
                      value={formData.email}
                      onChange={handleInputChange}
                      required
                      autoComplete="email"
                      placeholder="rahul@company.com"
                    />
                  </Field>
                  <Field label="Phone (WhatsApp)" htmlFor="rr-phone">
                    <input
                      id="rr-phone"
                      className="rr__input"
                      name="phone"
                      type="tel"
                      value={formData.phone}
                      onChange={handleInputChange}
                      required
                      autoComplete="tel"
                      placeholder="+91 98765 43210"
                    />
                  </Field>
                </div>

                <div className="rr__row">
                  <Field label="Password" htmlFor="rr-password">
                    <PasswordInput
                      id="rr-password"
                      name="password"
                      value={formData.password}
                      onChange={handleInputChange}
                      autoComplete="new-password"
                    />
                  </Field>
                  <Field
                    label="Confirm password"
                    htmlFor="rr-confirm"
                    hint={passwordMismatch ? "Passwords don't match yet" : undefined}
                    warn
                  >
                    <PasswordInput
                      id="rr-confirm"
                      name="confirmPassword"
                      value={formData.confirmPassword}
                      onChange={handleInputChange}
                      autoComplete="new-password"
                    />
                  </Field>
                </div>

                <Field
                  label={<>Referral code <small>(optional)</small></>}
                  htmlFor="rr-ref"
                  hint={refFromLink ? 'Referral code applied from link' : undefined}
                >
                  <input
                    id="rr-ref"
                    className="rr__input"
                    name="referralCode"
                    value={formData.referralCode}
                    onChange={handleInputChange}
                    disabled={refFromLink}
                    placeholder="Enter code if you have one"
                  />
                </Field>

                {/* DPDP Act 2023 Statutory Consent Checkbox */}
                <label
                  htmlFor="dpdp-reg-consent"
                  style={{
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: '10px',
                    padding: '10px 12px',
                    borderRadius: '12px',
                    border: '1px solid rgba(94, 242, 176, 0.2)',
                    background: 'rgba(3, 13, 8, 0.45)',
                    cursor: 'pointer',
                    fontSize: '12px',
                    lineHeight: 1.45,
                    color: 'var(--muted)',
                  }}
                >
                  <input
                    id="dpdp-reg-consent"
                    type="checkbox"
                    checked={agreedConsent}
                    onChange={(e) => setAgreedConsent(e.target.checked)}
                    style={{ marginTop: '2px', accentColor: '#10b981', width: '15px', height: '15px', flexShrink: 0 }}
                  />
                  <span>
                    I consent to the processing of my contact & company data under the{' '}
                    <strong style={{ color: 'var(--mint-bright)' }}>DPDP Act, 2023</strong>, and agree to receiving
                    account updates, CRM alerts, and communications via WhatsApp, SMS, and Email from RealSalePro.
                  </span>
                </label>

                {isAlreadyRegistered && (
                  <div className="rr__alert rr__alert--error" role="alert" style={{ flexDirection: 'column', gap: '8px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <AlertCircle aria-hidden="true" />
                      <span>
                        An account with <strong>{formData.email}</strong> already exists. Please sign in instead.
                      </span>
                    </div>
                    <Link to="/login" className="rr__link">
                      Sign in to your workspace →
                    </Link>
                  </div>
                )}

                {error && !isAlreadyRegistered && (
                  <div className="rr__alert rr__alert--error" role="alert">
                    <AlertCircle aria-hidden="true" />
                    <span>{error}</span>
                  </div>
                )}

                <button type="submit" className="rr__btn" disabled={loading}>
                  {loading ? (
                    <>
                      <Loader2 className="rr__spin" aria-hidden="true" />
                      Sending verification codes…
                    </>
                  ) : (
                    <>
                      Create free account
                      <ArrowRight aria-hidden="true" />
                    </>
                  )}
                </button>

                <p className="rr__fine">
                  By continuing you agree to our <Link to="/terms">Terms</Link> and{' '}
                  <Link to="/privacy">Privacy Policy</Link>.
                </p>
              </form>
            ) : (
              /* Step 2: Dual WhatsApp & Email OTP Verification */
              <form className="rr__form" onSubmit={verifyOtpAndRegister}>
                {/* WhatsApp OTP Box */}
                <div
                  style={{
                    padding: '14px',
                    borderRadius: '14px',
                    border: '1px solid rgba(94, 242, 176, 0.24)',
                    background: 'rgba(3, 13, 8, 0.5)',
                    display: 'grid',
                    gap: '10px',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <MessageSquare size={15} style={{ color: 'var(--mint-bright)' }} aria-hidden="true" />
                      <span className="rr__label">
                        WhatsApp code <small>({formData.phone})</small>
                      </span>
                      {whatsappOtp.trim().length === 6 && whatsappOtp.trim() === generatedWhatsappOtp && (
                        <CheckCircle2 size={14} style={{ color: 'var(--mint-bright)' }} aria-label="Matched" />
                      )}
                    </div>
                    {resendTimerWa > 0 ? (
                      <span className="rr__muted" style={{ fontSize: '11.5px' }}>Resend in <b>{resendTimerWa}s</b></span>
                    ) : (
                      <button
                        type="button"
                        onClick={handleResendWhatsapp}
                        disabled={isResendingWa}
                        className="rr__link rr__link--sm"
                        style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}
                      >
                        {isResendingWa ? <RefreshCw size={12} className="rr__spin" /> : null}
                        {isResendingWa ? 'Sending…' : 'Resend'}
                      </button>
                    )}
                  </div>
                  <input
                    id="rr-wa-otp"
                    className="rr__input rr__otp"
                    name="whatsappOtp"
                    value={whatsappOtp}
                    onChange={(e) => setWhatsappOtp(e.target.value.replace(/\D/g, '').slice(0, 6))}
                    required
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    placeholder="••••••"
                    maxLength={6}
                    autoFocus
                  />
                </div>

                {/* Email OTP Box */}
                <div
                  style={{
                    padding: '14px',
                    borderRadius: '14px',
                    border: '1px solid rgba(94, 242, 176, 0.24)',
                    background: 'rgba(3, 13, 8, 0.5)',
                    display: 'grid',
                    gap: '10px',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                      <Mail size={15} style={{ color: 'var(--mint-bright)', flexShrink: 0 }} aria-hidden="true" />
                      <span className="rr__label" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        Email code <small>({formData.email})</small>
                      </span>
                      {emailOtp.trim().length === 6 && emailOtp.trim() === generatedEmailOtp && (
                        <CheckCircle2 size={14} style={{ color: 'var(--mint-bright)', flexShrink: 0 }} aria-label="Matched" />
                      )}
                    </div>
                    {resendTimerEmail > 0 ? (
                      <span className="rr__muted" style={{ fontSize: '11.5px', flexShrink: 0 }}>Resend in <b>{resendTimerEmail}s</b></span>
                    ) : (
                      <button
                        type="button"
                        onClick={handleResendEmail}
                        disabled={isResendingEmail}
                        className="rr__link rr__link--sm"
                        style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', flexShrink: 0 }}
                      >
                        {isResendingEmail ? <RefreshCw size={12} className="rr__spin" /> : null}
                        {isResendingEmail ? 'Sending…' : 'Resend'}
                      </button>
                    )}
                  </div>
                  <input
                    id="rr-email-otp"
                    className="rr__input rr__otp"
                    name="emailOtp"
                    value={emailOtp}
                    onChange={(e) => setEmailOtp(e.target.value.replace(/\D/g, '').slice(0, 6))}
                    required
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    placeholder="••••••"
                    maxLength={6}
                  />
                </div>

                {error && (
                  <div className="rr__alert rr__alert--error" role="alert">
                    <AlertCircle aria-hidden="true" />
                    <span>{error}</span>
                  </div>
                )}
                {success && (
                  <div className="rr__alert rr__alert--ok" role="status">
                    <CheckCircle2 aria-hidden="true" />
                    <span>{success}</span>
                  </div>
                )}

                <button
                  type="submit"
                  className="rr__btn"
                  disabled={loading || whatsappOtp.trim().length < 6 || emailOtp.trim().length < 6}
                >
                  {loading ? (
                    <>
                      <Loader2 className="rr__spin" aria-hidden="true" />
                      Verifying & creating account…
                    </>
                  ) : (
                    <>
                      Verify both codes & create account
                      <ArrowRight aria-hidden="true" />
                    </>
                  )}
                </button>

                <div className="rr__actions">
                  <button
                    type="button"
                    onClick={() => {
                      setVerificationStep(false);
                      setError(null);
                      setSuccess(null);
                    }}
                    className="rr__link"
                    style={{ color: 'var(--muted)' }}
                  >
                    ← Change phone or email / go back
                  </button>
                </div>
              </form>
            )}

            <div className="rr__trust">
              <span><ShieldCheck aria-hidden="true" /> AES-256 encrypted</span>
              <span><CreditCard aria-hidden="true" /> No credit card</span>
              <span><Zap aria-hidden="true" /> Live in 2 minutes</span>
            </div>

            <p className="rr__switch">
              Already have an account?
              <Link to="/login">Log in</Link>
            </p>
          </div>
        </main>
      </div>
    </>
  );
}

function Field({
  label,
  htmlFor,
  hint,
  warn,
  children,
}: {
  label: React.ReactNode;
  htmlFor: string;
  hint?: string;
  warn?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className="rr__field">
      <label className="rr__label" htmlFor={htmlFor}>{label}</label>
      {children}
      {hint && <span className={`rr__hint ${warn ? 'rr__hint--warn' : ''}`}>{hint}</span>}
    </div>
  );
}

function PasswordInput(props: {
  id: string;
  name: string;
  value: string;
  onChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  autoComplete?: string;
}) {
  const [show, setShow] = useState(false);
  return (
    <div className="rr__control">
      <input
        {...props}
        className="rr__input rr__input--pw"
        type={show ? 'text' : 'password'}
        required
        placeholder="••••••••"
      />
      <button
        type="button"
        className="rr__eye"
        onClick={() => setShow((s) => !s)}
        aria-label={show ? 'Hide password' : 'Show password'}
      >
        {show ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
      </button>
    </div>
  );
}
