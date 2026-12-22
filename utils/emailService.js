const { Resend } = require('resend');

// Initialize Resend with API key
const resend = new Resend(process.env.RESEND_API_KEY);
const fromEmail = 'CritterTrack <noreply@crittertrack.net>';
const enquiryReceiver = process.env.ENQUIRY_EMAIL_RECEIVER || 'crittertrackowner@gmail.com';

/**
 * Generic send email function
 */
const sendEmail = async (to, subject, htmlContent) => {
    try {
        console.log('Attempting to send email to:', to);
        console.log('Using Resend API key:', process.env.RESEND_API_KEY ? 'Set' : 'NOT SET');
        
        const result = await resend.emails.send({
            from: fromEmail,
            to: to,
            subject: subject,
            html: htmlContent
        });
        
        console.log('✓ Email sent successfully to:', to);
        return result;
    } catch (error) {
        console.error('Error sending email to', to, ':', error);
        console.error('Error details:', error.message);
        console.error('Error response:', error.response?.data);
        throw error;
    }
};

/**
 * Send verification code email
 */
const sendVerificationEmail = async (email, code) => {
    try {
        console.log('Attempting to send verification email to:', email);
        console.log('Using Resend API key:', process.env.RESEND_API_KEY ? 'Set' : 'NOT SET');
        
        const result = await resend.emails.send({
            from: fromEmail,
            to: email,
            subject: 'CritterTrack - Email Verification Code',
            html: `
                <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
                    <h2 style="color: #ec4899;">Welcome to CritterTrack!</h2>
                    <p>Thank you for registering. Please use the following verification code to complete your registration:</p>
                    <div style="background-color: #f3f4f6; padding: 20px; text-align: center; margin: 20px 0;">
                        <h1 style="color: #ec4899; letter-spacing: 5px; margin: 0;">${code}</h1>
                    </div>
                    <p>This code will expire in 10 minutes.</p>
                    <p>If you didn't request this code, please ignore this email.</p>
                    <hr style="margin-top: 30px; border: none; border-top: 1px solid #e5e7eb;">
                    <p style="color: #6b7280; font-size: 12px;">CritterTrack - Breeding Registry Management</p>
                </div>
            `
        });
        
        console.log('Resend API response:', result);
    } catch (error) {
        console.error('Error sending verification email:', error);
        console.error('Error details:', error.message);
        console.error('Error response:', error.response?.data);
        throw error;
    }
};

/**
 * Send password reset email
 */
const sendPasswordResetEmail = async (email, resetToken) => {
    const resetUrl = `https://www.crittertrack.net/reset-password?token=${resetToken}&email=${encodeURIComponent(email)}`;
    
    try {
        // Resend's SDK resolves with { data, error } instead of throwing on API failures
        // (bad key, unverified domain, rate limit...), so the result must be checked or a
        // failed send looks like success.
        const { error: sendError } = await resend.emails.send({
            from: fromEmail,
            to: email,
            subject: 'CritterTrack - Password Reset Request',
            html: `
                <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
                    <h2 style="color: #ec4899;">Password Reset Request</h2>
                    <p>You requested to reset your password for your CritterTrack account.</p>
                    <p>Click the button below to reset your password:</p>
                    <div style="text-align: center; margin: 30px 0;">
                        <a href="${resetUrl}" style="background-color: #ec4899; color: white; padding: 12px 30px; text-decoration: none; border-radius: 5px; display: inline-block;">Reset Password</a>
                    </div>
                    <p>Or copy and paste this link into your browser:</p>
                    <p style="color: #6b7280; word-break: break-all;">${resetUrl}</p>
                    <p><strong>This link will expire in 1 hour.</strong></p>
                    <p>If you didn't request this reset, please ignore this email.</p>
                    <hr style="margin-top: 30px; border: none; border-top: 1px solid #e5e7eb;">
                    <p style="color: #6b7280; font-size: 12px;">CritterTrack - Breeding Registry Management</p>
                </div>
            `
        });
        if (sendError) {
            throw new Error(`Resend rejected password reset email: ${sendError.name || ''} ${sendError.message || ''}`.trim());
        }
    } catch (error) {
        console.error('Error sending password reset email:', error);
        throw error;
    }
};

const sendRecoveryEmailVerificationCode = async (email, code) => {
    await sendEmail(
        email,
        'CritterTrack - Recovery Email Verification',
        `
            <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
                <h2 style="color: #ec4899;">Verify Your Recovery Email</h2>
                <p>Use this code to verify the recovery email address for your CritterTrack account:</p>
                <div style="background-color: #f3f4f6; padding: 20px; text-align: center; margin: 20px 0;">
                    <h1 style="color: #ec4899; letter-spacing: 5px; margin: 0;">${code}</h1>
                </div>
                <p>This code expires in 10 minutes. If you did not request this, you can ignore this email.</p>
                <p style="color: #6b7280; font-size: 12px;">CritterTrack - Breeding Registry Management</p>
            </div>
        `
    );
};

const sendLoginEmailRecovery = async (email, loginEmails) => {
    const safeEmails = loginEmails.map(value => value.replace(/[&<>"']/g, character => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[character])).join('<br>');
    await sendEmail(
        email,
        'CritterTrack - Sign-in Email Recovery',
        `
            <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
                <h2 style="color: #ec4899;">Your CritterTrack Sign-in Email</h2>
                <p>You requested a reminder of the sign-in email associated with this recovery address:</p>
                <p style="background-color: #f3f4f6; padding: 16px; line-height: 1.8;">${safeEmails}</p>
                <p>If you did not request this reminder, you can ignore this email.</p>
                <p style="color: #6b7280; font-size: 12px;">CritterTrack - Breeding Registry Management</p>
            </div>
        `
    );
};

/**
 * Send animal enquiry notification to owner
 */
const sendEnquiryNotification = async (enquiryData) => {
  const {
    name, email, phone, message, contactPreference, enquiryPurpose,
    enclosureType, existingMiceCount, animalId, policyAgreements,
  } = enquiryData;

  try {
    console.log('[ENQUIRY EMAIL] Sending enquiry notification for:', name, email);

    const result = await resend.emails.send({
      from: fromEmail,
      to: enquiryReceiver,
      subject: `[CritterTrack] New Enquiry — ${enquiryPurpose === 'pets' ? 'Pets' : 'Breeding'} — ${name}`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          <h2 style="color: #ec4899;">New Animal Enquiry</h2>
          <div style="background-color: #f3f4f6; padding: 15px; border-radius: 5px; margin: 20px 0;">
            <p><strong>Name:</strong> ${name}</p>
            <p><strong>Email:</strong> ${email}</p>
            <p><strong>Phone:</strong> ${phone || '—'}</p>
            <p><strong>Contact preference:</strong> ${contactPreference}</p>
            <p><strong>Enquiring for:</strong> ${enquiryPurpose === 'pets' ? 'Pets' : 'Breeding'}</p>
            ${animalId ? `<p><strong>Animal ID:</strong> ${animalId}</p>` : ''}
            <p><strong>Enclosure:</strong> ${enclosureType || '—'}</p>
            <p><strong>Existing mice count:</strong> ${existingMiceCount || '—'}</p>
            <p><strong>Message:</strong><br>${message || '(none provided)'}</p>
            <p><strong>Submitted:</strong> ${new Date().toLocaleString()}</p>
          </div>
          <hr style="margin-top: 30px; border: none; border-top: 1px solid #e5e7eb;">
          <p style="color: #6b7280; font-size: 12px;">CritterTrack — New Enquiry Notification</p>
        </div>
      `,
    });

    console.log('[ENQUIRY EMAIL] Email sent successfully:', result);
    return result;
  } catch (error) {
    console.error('[ENQUIRY EMAIL] Error sending enquiry notification:', error);
    throw error;
  }
};

/**
 * Send bug report notification to admin
 */
const sendBugReportNotification = async (reportData) => {
    const { userName, userEmail, category, description, stepsToReproduce, images, page, createdAt } = reportData;

    // Generate HTML for images if they exist
    let imagesHtml = '';
    if (images && images.length > 0) {
        imagesHtml = `
            <h3>Attached Images (${images.length}):</h3>
            <div style="display: flex; flex-wrap: wrap; gap: 10px;">
                ${images.map(url => `
                    <a href="${url}" target="_blank" style="display: block; width: 150px; height: 150px; border: 1px solid #ddd; border-radius: 5px; overflow: hidden;">
                        <img src="${url}" alt="Bug Report Image" style="width: 100%; height: 100%; object-fit: cover;">
                    </a>
                `).join('')}
            </div>
        `;
    }
    
    try {
        await resend.emails.send({
            from: fromEmail,
            to: 'crittertrackowner@gmail.com',
            subject: `[CritterTrack] New ${category} Submitted`,
            html: `
                <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
                    <h2 style="color: #ec4899;">New ${category}</h2>
                    <div style="background-color: #f3f4f6; padding: 15px; border-radius: 5px; margin: 20px 0;">
                        <p><strong>Reporter:</strong> ${userName} (${userEmail})</p>
                        <p><strong>Category:</strong> <span style="background-color: #ec4899; color: white; padding: 3px 10px; border-radius: 3px;">${category}</span></p>
                        <p><strong>Page:</strong> ${page}</p>
                        <p><strong>Images:</strong> ${images && images.length > 0 ? `Yes (${images.length})` : 'None'}</p>
                        <p><strong>Submitted:</strong> ${new Date(createdAt).toLocaleString()}</p>
                    </div>
                    <h3>Description:</h3>
                    <p style="background-color: #f9fafb; padding: 15px; border-left: 3px solid #ec4899;">${description}</p>
                    ${stepsToReproduce ? `
                    <h3>Steps to Reproduce:</h3>
                    <p style="background-color: #f9fafb; padding: 15px; border-left: 3px solid #f59e0b; white-space: pre-wrap;">${stepsToReproduce}</p>
                    ` : ''}
                    ${imagesHtml}
                    <hr style="margin-top: 30px; border: none; border-top: 1px solid #e5e7eb;">
                    <p style="color: #6b7280; font-size: 12px;">CritterTrack Admin Notification</p>
                </div>
            `
        });
    } catch (error) {
        console.error('Error sending bug report notification:', error);
        throw error;
    }
};

/**
 * Send genetics feedback notification to admin
 */
const sendGeneticsFeedbackNotification = async (feedbackData) => {
    const { userName, userEmail, phenotype, genotype, feedback, createdAt } = feedbackData;
    
    try {
        await resend.emails.send({
            from: fromEmail,
            to: 'crittertrackowner@gmail.com',
            subject: '[CritterTrack] New Genetics Calculator Feedback',
            html: `
                <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
                    <h2 style="color: #ec4899;">New Genetics Calculator Feedback</h2>
                    <div style="background-color: #f3f4f6; padding: 15px; border-radius: 5px; margin: 20px 0;">
                        <p><strong>Reporter:</strong> ${userName} (${userEmail})</p>
                        <p><strong>Submitted:</strong> ${new Date(createdAt).toLocaleString()}</p>
                    </div>
                    <h3>Phenotype Result:</h3>
                    <p style="background-color: #fef2f2; padding: 10px; border-left: 3px solid #ef4444;">${phenotype}</p>
                    <h3>Genotype Input:</h3>
                    <p style="background-color: #f9fafb; padding: 10px; border-left: 3px solid #6b7280; font-family: monospace;">${genotype}</p>
                    <h3>User Feedback:</h3>
                    <p style="background-color: #f9fafb; padding: 15px; border-left: 3px solid #ec4899;">${feedback}</p>
                    <hr style="margin-top: 30px; border: none; border-top: 1px solid #e5e7eb;">
                    <p style="color: #6b7280; font-size: 12px;">CritterTrack Admin Notification</p>
                </div>
            `
        });
    } catch (error) {
        console.error('Error sending genetics feedback notification:', error);
        throw error;
    }
};

/**
 * Send general feedback notification to admin
 */
const sendFeedbackNotification = async (feedbackData) => {
    const { userName, userEmail, userIdPublic, species, feedback, type, createdAt } = feedbackData;
    
    try {
        await resend.emails.send({
            from: fromEmail,
            to: 'crittertrackowner@gmail.com',
            subject: `[CritterTrack] New ${type === 'species-values' ? 'Species Values Suggestion' : type === 'species-customization' ? 'Species' : 'General'} Feedback`,
            html: `
                <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
                    <h2 style="color: #ec4899;">New ${type === 'species-values' ? 'Species Gestation/Weaning Values' : type === 'species-customization' ? 'Species Customization' : 'General'} Feedback</h2>
                    <div style="background-color: #f3f4f6; padding: 15px; border-radius: 5px; margin: 20px 0;">
                        <p><strong>From:</strong> ${userName} (${userEmail})</p>
                        <p><strong>User ID:</strong> ${userIdPublic}</p>
                        <p><strong>Type:</strong> <span style="background-color: #ec4899; color: white; padding: 3px 10px; border-radius: 3px;">${type}</span></p>
                        ${species ? `<p><strong>Species:</strong> ${species}</p>` : ''}
                        <p><strong>Submitted:</strong> ${new Date(createdAt).toLocaleString()}</p>
                    </div>
                    <h3>Feedback:</h3>
                    <p style="background-color: #f9fafb; padding: 15px; border-left: 3px solid #ec4899;">${feedback}</p>
                    <hr style="margin-top: 30px; border: none; border-top: 1px solid #e5e7eb;">
                    <p style="color: #6b7280; font-size: 12px;">CritterTrack Admin Notification</p>
                </div>
            `
        });
    } catch (error) {
        console.error('Error sending feedback notification:', error);
        throw error;
    }
};

/**
 * Notify admin when a user replies to a moderation conversation
 */
const sendModConversationReplyNotification = async ({ adminEmail, userIdPublic, userName, messagePreview }) => {
    try {
        await resend.emails.send({
            from: fromEmail,
            to: adminEmail,
            subject: `[CritterTrack] Mod conversation reply from ${userIdPublic}`,
            html: `
                <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
                    <h2 style="color: #ec4899;">New Reply in Moderation Conversation</h2>
                    <div style="background-color: #f3f4f6; padding: 15px; border-radius: 5px; margin: 20px 0;">
                        <p><strong>From:</strong> ${userName || userIdPublic} (${userIdPublic})</p>
                        <p><strong>Time:</strong> ${new Date().toLocaleString()}</p>
                    </div>
                    <h3>Message:</h3>
                    <p style="background-color: #f9fafb; padding: 15px; border-left: 3px solid #ec4899;">${messagePreview}</p>
                    <p><a href="https://www.crittertrack.net" style="color: #ec4899;">Log in to CritterTrack</a> to view and respond to this conversation.</p>
                    <hr style="margin-top: 30px; border: none; border-top: 1px solid #e5e7eb;">
                    <p style="color: #6b7280; font-size: 12px;">CritterTrack Admin Notification</p>
                </div>
            `
        });
        console.log('[MOD REPLY EMAIL] Notification sent to:', adminEmail);
    } catch (error) {
        console.error('[MOD REPLY EMAIL] Failed to send notification:', error);
        // Don't throw email failure shouldn't block the message from being saved
    }
};

module.exports = {
    sendEmail,
    sendVerificationEmail,
    sendPasswordResetEmail,
    sendRecoveryEmailVerificationCode,
    sendLoginEmailRecovery,
    sendEnquiryNotification,
    sendBugReportNotification,
    sendGeneticsFeedbackNotification,
    sendFeedbackNotification,
    sendModConversationReplyNotification
};
