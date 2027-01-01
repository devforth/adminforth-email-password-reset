import AdminForth, { AdminForthPlugin, Filters, suggestIfTypo } from "adminforth";
import type { IAdminForth, IHttpServer, AdminForthComponentDeclaration, AdminForthResourceColumn, AdminForthDataTypes, AdminForthResource } from "adminforth";
import type { PluginOptions } from './types.js';
import { SendEmailCommand, SESClient } from '@aws-sdk/client-ses';
import validator from 'validator';
import { z } from "zod";
import { createHash } from 'crypto';

const resetPasswordBodySchema = z.object({
  email: z.string(),
  url: z.string(),
}).strict();

const resetPasswordConfirmBodySchema = z.object({
  token: z.string(),
  password: z.string(),
}).strict();

export default class EmailPasswordReset extends AdminForthPlugin {
  options: PluginOptions;
  emailField!: AdminForthResourceColumn;
  passwordField!: AdminForthResourceColumn;
  authResourceId!: string;
  passwordHashField!: string;
  primaryKeyColumn!: AdminForthResourceColumn;

  constructor(options: PluginOptions) {
    super(options, import.meta.url);
    this.options = options;
    this.shouldHaveSingleInstancePerWholeApp = () => true;
  }

  async modifyResourceConfig(adminforth: IAdminForth, resourceConfig: AdminForthResource) {
    super.modifyResourceConfig(adminforth, resourceConfig);

    // find field with name resourceConfig.emailField in adminforth.auth.usersResourceId and show error if it doesn't exist
    const { usersResourceId, passwordHashField } = adminforth.config.auth!;
    const authResource = adminforth.config.resources.find(r => r.resourceId === usersResourceId);
    if (!authResource) {
      throw new Error(`Resource with id config.auth.usersResourceId=${usersResourceId} not found`);
    }
    this.authResourceId = authResource.resourceId;
    this.passwordHashField = passwordHashField;
    this.primaryKeyColumn = authResource.columns.find(c => c.primaryKey)!;

    const emailField = authResource.columns.find(f => f.name === this.options.emailField);
    if (!emailField) {
      const similar = suggestIfTypo(authResource.columns.map(f => f.name), this.options.emailField);

      throw new Error(`Field with name ${this.options.emailField} not found in resource ${authResource.resourceId}.
        ${similar ? `Did you mean ${similar}?` : ''}
      `);
    }
    this.emailField = emailField;

    if (!this.options.passwordField) {
      throw new Error(`passwordField is required to get password constraints and should be a name of virtual field in auth resource`);
    }

    const passwordField = authResource.columns.find(f => f.name === this.options.passwordField);
    if (!passwordField) {
      const similar = suggestIfTypo(authResource.columns.map(f => f.name), this.options.passwordField);

      throw new Error(`Field with name ${this.options.passwordField} not found in resource ${authResource.resourceId}.
        ${similar ? `Did you mean ${similar}?` : ''}
      `);
    }
    this.passwordField = passwordField;

    if (!this.options.adapter) {
      throw new Error('Adapter is required. Please provide a valid adapter in the plugin options.');
    }


    (adminforth.config.customization.loginPageInjections.underLoginButton as Array<any>).push({ 
      file: this.componentPath('ResetPasswordUnderLogin.vue'), meta: { afOrder: this.options.loginPageComponentOrder || 0} }
    );
    const underInputs = this.options.pageInjection?.underInputs;
    if (underInputs && !/\.\w+$/.test(underInputs)) {
      // the docs showed this path without .vue, and such an import fails the SPA build
      this.options.pageInjection!.underInputs = `${underInputs}.vue`;
    }
    adminforth.config.customization.customPages.push({
      path:'/reset-password',
      component: { 
        file: this.componentPath('ResetPassword.vue'), 
        meta: { 
          sidebarAndHeader: "none", 
          hideFromSearchEngines: true,
          pluginInstanceId: this.pluginInstanceId,
          passwordField: {
            minLength: passwordField.minLength,
            maxLength: passwordField.maxLength,
            validation: passwordField.validation
          },
          pageInjection: this.options.pageInjection
        }
      }
    })
    if (this.options.pageInjection?.panelHeader) {
      adminforth.codeInjector.registerCustomComponent(this.options.pageInjection.panelHeader);
    }
    if (this.options.pageInjection?.underInputs) {
      adminforth.codeInjector.registerCustomComponent(this.options.pageInjection.underInputs);
    }

    // simply modify resourceConfig or adminforth.config. You can get access to plugin options via this.options;
  }
  
  validateConfigAfterDiscover(adminforth: IAdminForth, resourceConfig: AdminForthResource) {
    // optional method where you can safely check field types after database discovery was performed

    this.options.adapter.validate();

    const rawOrigins = this.options.expectedOrigin;
    const originList = Array.isArray(rawOrigins) ? rawOrigins : [rawOrigins];
    if (!rawOrigins || originList.length === 0 || originList.some(o => !o)) {
      throw new Error(
        'EmailPasswordReset: expectedOrigin is required. Set it to the admin panel origin(s) ' +
        '(e.g. "https://admin.example.com") so reset links can only point to a trusted host.'
      );
    }
    for (const origin of originList) {
      try {
        if (new URL(origin).origin === 'null') {
          console.error(`EmailPasswordReset: expectedOrigin "${origin}" is ignored, it has to start with http:// or https://`);
        }
      } catch {
        throw new Error(`EmailPasswordReset: expectedOrigin "${origin}" is not a valid absolute URL/origin.`);
      }
    }
  }

  getAllowedOrigins(): string[] {
    const rawOrigins = this.options.expectedOrigin;
    const originList = Array.isArray(rawOrigins) ? rawOrigins : [rawOrigins];
    return originList.map(o => new URL(o).origin).filter(o => o !== 'null');
  }

  /**
   * Short non-reversible digest of the user's current password hash. It is put into the reset token
   * and re-checked on confirm, so as soon as the password is changed (by this link or any other way)
   * every previously issued link for this user stops working, without relying on any storage.
   */
  passwordHashDigest(passwordHash: string | null | undefined): string {
    return createHash('sha256').update(passwordHash || '').digest('hex').slice(0, 16);
  }

  /**
   * Same constraints which reset form checks on the frontend. Repeated here because the endpoint can be
   * called directly (e.g. from Postman), bypassing the form.
   */
  validatePassword(password: string): string | null {
    if (!password) {
      return 'Password is required';
    }
    const { minLength, maxLength, validation } = this.passwordField;
    if (minLength !== undefined && password.length < minLength) {
      return `Password must be at least ${minLength} characters long`;
    }
    if (maxLength !== undefined && password.length > maxLength) {
      return `Password must be at most ${maxLength} characters long`;
    }
    return AdminForth.Utils.applyRegexValidation(password, validation) || null;
  }

  normalizeEmail(email: string): string {
    const normalize = (this.emailField as AdminForthResourceColumn & { normalize?: (value: any) => any }).normalize;
    return normalize ? normalize(email) : email;
  }

  instanceUniqueRepresentation(pluginOptions: any) : string {
    // optional method to return unique string representation of plugin instance. 
    // Needed if plugin can have multiple instances on one resource 
    return `single`;
  }

  setupEndpoints(server: IHttpServer) {
    server.endpoint({
      method: 'POST',
      path: `/plugin/${this.pluginInstanceId}/reset-password`,
      agent: { hiddenFromAgents: true },
      noAuth: true,
      request_schema: resetPasswordBodySchema,
      handler: async ({ body, response }) => {
        const data = body as z.infer<typeof resetPasswordBodySchema>;
        const { email, url } = data;
        const normalizedEmail = this.normalizeEmail(email);

        // validate email
        if (!normalizedEmail || typeof normalizedEmail !== 'string' || !validator.isEmail(normalizedEmail)) {
          return { error: 'Invalid email address', ok: false };
        }

        let resetLink: string;
        try {
          const parsedUrl = new URL(url);
          if (!this.getAllowedOrigins().includes(parsedUrl.origin)) {
            return { error: 'Invalid reset url', ok: false };
          }
          parsedUrl.hash = '';
          resetLink = parsedUrl.toString();
        } catch {
          return { error: 'Invalid reset url', ok: false };
        }

        const af = await this.adminforth.resource(this.authResourceId).get(Filters.EQ(this.emailField.name, normalizedEmail));
        if (af) {
          const brandName = this.adminforth.config.customization.brandName;
          const brandNameHtml = String(brandName).replace(/&/g, '&amp;').replace(/</g, '&lt;');
          // the lookup may match by collation (e.g. accent-insensitive MySQL), so mail only the address stored in the account
          const storedEmail = af[this.emailField.name];

          const resetToken = this.adminforth.auth.issueJWT(
            {
              email: storedEmail,
              issuer: brandName,
              ph: this.passwordHashDigest(af[this.passwordHashField]),
            },
            'tempResetPassword',
            '2h'
          );

          const resetUrlWithToken = (() => {
            const u = new URL(resetLink);
            u.searchParams.set('token', resetToken);
            return u.toString();
          })();

          const emailText = `
                    Dear user,
                    To reset your ${brandName} password, click the link below:\n\n

                    ${resetUrlWithToken}\n\n

                    If you didn't request this, please ignore this email.\n\n
                    Link is valid for 2 hours.\n\n

                    Thanks,
                    The ${brandName} Team
                                      
                  `;
          
          const emailHtml = `
                  <html>
                    <head></head>
                    <body>
                      <p>Dear user,</p>
                      <p>To reset your ${brandNameHtml} password, click the link below:</p>
                      <p><a href="${resetUrlWithToken}">Reset password</a></p>
                      <p>If you didn't request this, please ignore this email.</p>
                      <p>Link is valid for 2 hours.</p>
                      <p>Thanks,</p>
                      <p>The ${brandNameHtml} Team</p>
                    </body>
                  </html>


                  `;
          const emailSubject = `Password reset request at ${brandName}`;
          // send email with AWS SES this.options.providerOptions.AWS_SES
          Promise.resolve()
            .then(() => this.options.adapter.sendEmail(this.options.sendFrom, storedEmail, emailText, emailHtml, emailSubject))
            .then((result) => { if (result?.error) throw result.error; })
            .catch((error) => console.error('Failed to send password reset email:', error));
        }

        return { ok: true };
      }
    });

    server.endpoint({
      method: 'POST',
      path: `/plugin/${this.pluginInstanceId}/reset-password-confirm`,
      agent: { hiddenFromAgents: true },
      noAuth: true,
      request_schema: resetPasswordConfirmBodySchema,
      handler: async ({ body, response }) => {
        const data = body as z.infer<typeof resetPasswordConfirmBodySchema>;
        const { token, password } = data;

        const decoded = await this.adminforth.auth.verify(token, 'tempResetPassword', false);
        if (!decoded) {
          return { error: 'Invalid token', ok:false };
        }

        const passwordError = this.validatePassword(password);
        if (passwordError) {
          return { error: passwordError, ok: false };
        }

        const normalizedEmail = this.normalizeEmail(decoded.email);
        const af = await this.adminforth.resource(this.authResourceId).get(Filters.EQ(this.emailField.name, normalizedEmail));
        if (af) {
          // token is bound to the password which was actual when the link was issued, so the link
          // becomes unusable once the password was changed (e.g. by this very link before)
          if (decoded.ph !== this.passwordHashDigest(af[this.passwordHashField])) {
            return { error: 'Token has already been used', ok: false };
          }

          const newPasswordHash = await AdminForth.Utils.generatePasswordHash(password);
          // update password
          await this.adminforth.resource(this.authResourceId).update(af[this.primaryKeyColumn.name], { [this.passwordHashField]: newPasswordHash });
        }

        return { ok: true };
      }
    });

  }

}
