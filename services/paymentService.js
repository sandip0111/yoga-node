"use strict";
const paymentRepo = require("../repositories/paymentRepository");
const Razorpay = require("razorpay");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const handlebars = require("handlebars");
const constants = require("../helpers/constants.json");
const { transporter } = require("../helpers/nodemail");
const axios = require("axios");
const stripe = require("stripe")(process.env.STRIP_KEY);
const studentRepo = require("../repositories/studentRepository");
const sendMail = require("../helpers/nodemail");
const mongoose = require("mongoose");
const courseRepo = require("../repositories/courseRepository");
const helper = require("../helpers/helper");
const paymentTrackingService = require("./paymentTrackingService");
const { MonthEnum } = require("../models/rishikeshStudent");

function extractClientData(req) {
  if (!req) {
    return {
      clientIp: "",
      userAgent: "",
      fbc: "",
      fbp: "",
    };
  }

  return {
    clientIp:
      req.ip ||
      req.connection?.remoteAddress ||
      req.socket?.remoteAddress ||
      (req.connection?.socket ? req.connection.socket.remoteAddress : null) ||
      req.headers?.["x-forwarded-for"]?.split(",")[0] ||
      req.headers?.["x-real-ip"] ||
      "",
    userAgent: req.get?.("User-Agent") || "",
    fbc: req.body?.fbc || req.query?.fbc || req.cookies?._fbc || "",
    fbp: req.body?.fbp || req.query?.fbp || req.cookies?._fbp || "",
  };
}

const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET,
});
const PAYPAL_CURRENCY = "USD";
function getPayPalBaseUrl() {
  const explicitBaseUrl = process.env.PAYPAL_BASE_URL;
  if (explicitBaseUrl) {
    return explicitBaseUrl.replace(/\/$/, "");
  }

  const mode = (process.env.PAYPAL_MODE || "sandbox").toLowerCase();
  const baseUrl =
    mode === "live" || mode === "production"
      ? process.env.PAYPAL_LIVE_BASE_URL
      : process.env.PAYPAL_SANDBOX_BASE_URL;

  if (!baseUrl) {
    throw new Error("PayPal base URL is not configured");
  }

  return baseUrl.replace(/\/$/, "");
}

function getPayPalRedirectUrl(pathName) {
  const mainUrl = (process.env.MAIN_URL || "").replace(/\/$/, "");
  if (mainUrl) {
    return `${mainUrl}${pathName}`;
  }
  return process.env.STRIP_URL;
}

function formatPayPalAmount(amount) {
  const numericAmount = Number(amount);
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
    throw new Error("Invalid PayPal amount");
  }
  return numericAmount.toFixed(2);
}

// PayPal access tokens are valid for several hours; reuse one instead of
// requesting a new token for every API call (crons make many calls).
let cachedPayPalToken = null;
let cachedPayPalTokenExpiresAt = 0;
let cachedPayPalTokenBaseUrl = "";

async function getPayPalAccessToken() {
  if (!process.env.PAYPAL_CLIENT_ID || !process.env.PAYPAL_CLIENT_SECRET) {
    throw new Error("PayPal credentials are not configured");
  }

  const baseUrl = getPayPalBaseUrl();
  if (
    cachedPayPalToken &&
    cachedPayPalTokenBaseUrl === baseUrl &&
    Date.now() < cachedPayPalTokenExpiresAt
  ) {
    return cachedPayPalToken;
  }

  const response = await axios.post(
    `${getPayPalBaseUrl()}/v1/oauth2/token`,
    "grant_type=client_credentials",
    {
      auth: {
        username: process.env.PAYPAL_CLIENT_ID,
        password: process.env.PAYPAL_CLIENT_SECRET,
      },
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
    },
  );
  const expiresInSeconds = Number(response.data.expires_in) || 0;
  cachedPayPalToken = response.data.access_token;
  cachedPayPalTokenBaseUrl = baseUrl;
  // Refresh 5 minutes before PayPal's expiry to avoid using a stale token.
  cachedPayPalTokenExpiresAt =
    Date.now() + Math.max(expiresInSeconds - 300, 0) * 1000;
  return cachedPayPalToken;
}

async function callPayPal(method, resourcePath, data, requestId) {
  const send = async () => {
    const accessToken = await getPayPalAccessToken();
    return axios({
      method,
      url: `${getPayPalBaseUrl()}${resourcePath}`,
      data,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        ...(requestId ? { "PayPal-Request-Id": requestId } : {}),
      },
    });
  };

  try {
    const response = await send();
    return response.data;
  } catch (error) {
    // A revoked/expired cached token: drop it and retry once with a fresh one.
    if (error.response?.status === 401 && cachedPayPalToken) {
      cachedPayPalToken = null;
      cachedPayPalTokenExpiresAt = 0;
      const response = await send();
      return response.data;
    }
    throw error;
  }
}

function getPayPalApproveUrl(order) {
  return order.links?.find((link) => link.rel === "approve")?.href || "";
}

function getPayPalCapture(order) {
  return order.purchase_units?.[0]?.payments?.captures?.[0] || null;
}

async function capturePayPalOrder(orderId, payDbId) {
  return callPayPal(
    "post",
    `/v2/checkout/orders/${orderId}/capture`,
    {},
    `200TTC-capture-${payDbId}-${orderId}`,
  );
}

async function getPayPalOrder(orderId) {
  return callPayPal("get", `/v2/checkout/orders/${orderId}`);
}

async function completePayPal200TTCPayment(order, reqBody, req) {
  const capture = getPayPalCapture(order);
  if (!capture || capture.status !== "COMPLETED") {
    throw new Error("PayPal payment was not completed");
  }

  const paymentDetails = await paymentRepo.getPaymentDetailsById(
    reqBody.payDbId,
  );
  if (!paymentDetails) {
    throw new Error("Payment record not found");
  }
  const capturedCurrency = String(
    capture.amount?.currency_code || "",
  ).toUpperCase();
  const expectedCurrency = String(paymentDetails.currency || "").toUpperCase();
  const capturedAmount = Number(capture.amount?.value || 0);
  const expectedMaxAmount = Number(paymentDetails.price || 0);
  if (
    capturedCurrency !== expectedCurrency ||
    !Number.isFinite(capturedAmount) ||
    capturedAmount <= 0 ||
    capturedAmount > expectedMaxAmount
  ) {
    throw new Error("PayPal payment amount verification failed");
  }

  const user = await paymentRepo.update200TTCata(
    reqBody.payDbId,
    capture.id,
    true,
    reqBody.installment,
    reqBody.dueAmnt,
  );
  await savePranaArambhOn200TTC(user, reqBody);
  await helper.send200TTCInstalmentEmail(user, reqBody);
  const clientData = req ? extractClientData(req) : {};
  paymentTrackingService.track200TTCPurchase(
    {
      paymentId: capture.id,
      ...clientData,
    },
    user,
  );

  return {
    status: 200,
    data: {
      status: "success",
      paymtId: capture.id,
      amount: Number(capture.amount?.value || user.price || 0),
      currency: capture.amount?.currency_code || user.currency,
    },
  };
}
function checkoutRazorpayForPranicPurification(reqBody) {
  return new Promise(async (resolve, reject) => {
    try {
      let userData = {
        name: reqBody.name,
        email: reqBody.email,
        phoneNumber: reqBody.phoneNumber,
        address: reqBody.address ?? "",
        paymentStatus: "pending",
        price: reqBody.price,
        currency: reqBody.currency,
        courseStartDate: reqBody.courseStartDate || new Date("2027-01-07"),
        courseTimeDuration: reqBody.courseTimeDuration,
        month: reqBody.month || "January, 2027",
        paymentType: "razorpay",
      };
      const pay = await paymentRepo.createPranicUserData(userData);
      const amountInSubunits = reqBody.price * 100;
      const options = {
        amount: amountInSubunits,
        currency: reqBody.currency,
        receipt: `pranic_${pay._id}`,
        payment_capture: 1,
      };
      const order = await razorpay.orders.create(options);
      await paymentRepo.pranicPurificationUpdateById(pay._id, {
        paymentId: order.id,
      });
      return resolve({
        orderId: order.id,
        razorpayKey: process.env.RAZORPAY_KEY_ID,
        payDbId: pay._id,
        amount: amountInSubunits,
        currency: reqBody.currency,
        name: reqBody.name,
        email: reqBody.email,
        phoneNumber: reqBody.phoneNumber,
      });
    } catch (error) {
      return reject(error);
    }
  });
}
function getRazorPaymentResultPranicPurification({
  razorpay_order_id,
  razorpay_payment_id,
  razorpay_signature,
  payDbId,
  password,
  req,
}) {
  return new Promise(async (resolve, reject) => {
    try {
      const hmac = crypto.createHmac("sha256", razorpay.key_secret);
      hmac.update(razorpay_order_id + "|" + razorpay_payment_id);
      const generated_signature = hmac.digest("hex");
      if (generated_signature === razorpay_signature) {
        const user = await paymentRepo.updatePranicUserData(
          payDbId,
          razorpay_payment_id,
          true,
        );
        const couponCode = generateCouponCode(user.name);
        const couponcodeData = {
          code: couponCode,
          slug: constants.SLUG.PRANA_ARAMBH,
          email: user.email,
          studentId: user._id,
        };
        // await paymentRepo.createCouponCodeData(couponcodeData);
        createPranicPurificationStudent(user, password);
        helper.completePranicPurificationAutomationEmail(user, password);
        const clientData = req ? extractClientData(req) : {};
        paymentTrackingService.trackPranicPurificationPurchase(
          {
            paymentId: razorpay_payment_id,
            ...clientData,
          },
          user,
        );
        return resolve({
          status: "success",
          paymentId: razorpay_payment_id,
          orderId: razorpay_order_id,
        });
      } else {
        await paymentRepo.updatePranicUserData(payDbId, null, false);
        return reject("Payment verification failed");
      }
    } catch (error) {
      return reject(error);
    }
  });
}
function checkoutRazorpayForPranicPurificationII(reqBody) {
  return new Promise(async (resolve, reject) => {
    try {
      let userData = {
        name: reqBody.name,
        email: reqBody.email,
        phoneNumber: reqBody.phoneNumber,
        address: reqBody.address ?? "",
        paymentStatus: "pending",
        price: reqBody.price,
        currency: reqBody.currency,
        courseStartDate: new Date("2026-05-15T00:00:00"),
        courseTimeDuration: "6.30 PM IST",
        paymentType: "razorpay",
      };
      const pay = await paymentRepo.createPranicIIUserData(userData);
      const amountInSubunits = reqBody.price * 100;
      const options = {
        amount: amountInSubunits,
        currency: reqBody.currency,
        receipt: `pranic_II_${pay._id}`,
        payment_capture: 1,
      };
      const order = await razorpay.orders.create(options);
      await paymentRepo.pranicPurificationIIUpdateById(pay._id, {
        paymentId: order.id,
      });
      return resolve({
        orderId: order.id,
        razorpayKey: process.env.RAZORPAY_KEY_ID,
        payDbId: pay._id,
        amount: amountInSubunits,
        currency: reqBody.currency,
        name: reqBody.name,
        email: reqBody.email,
        phoneNumber: reqBody.phoneNumber,
      });
    } catch (error) {
      return reject(error);
    }
  });
}
function getRazorPaymentResultPranicPurificationII({
  razorpay_order_id,
  razorpay_payment_id,
  razorpay_signature,
  payDbId,
  password,
  req,
}) {
  return new Promise(async (resolve, reject) => {
    try {
      const hmac = crypto.createHmac("sha256", razorpay.key_secret);
      hmac.update(razorpay_order_id + "|" + razorpay_payment_id);
      const generated_signature = hmac.digest("hex");
      if (generated_signature === razorpay_signature) {
        const user = await paymentRepo.updatePranicIIUserData(
          payDbId,
          razorpay_payment_id,
          true,
        );
        const couponCode = generateCouponCode(user.name);
        const couponcodeData = {
          code: couponCode,
          slug: constants.SLUG.PRANA_ARAMBH,
          email: user.email,
          studentId: user._id,
        };
        // await paymentRepo.createCouponCodeData(couponcodeData);
        await createPranicPurificationIIStudent(user, password);
        await helper.completePranicPurificationIIAutomationEmail(
          user,
          password,
        );
        const clientData = req ? extractClientData(req) : {};
        paymentTrackingService.trackPranicPurificationIIPurchase(
          {
            paymentId: razorpay_payment_id,
            ...clientData,
          },
          user,
        );
        return resolve({
          status: "success",
          paymentId: razorpay_payment_id,
          orderId: razorpay_order_id,
        });
      } else {
        await paymentRepo.updatePranicIIUserData(payDbId, null, false);
        return reject("Payment verification failed");
      }
    } catch (error) {
      return reject(error);
    }
  });
}

function generateCouponCode(name) {
  const namePart = name
    .substring(0, Math.min(4, name.length))
    .trim()
    .toUpperCase();
  const now = new Date();
  const datePart =
    now.getFullYear().toString() +
    String(now.getMonth() + 1).padStart(2, "0") +
    String(now.getDate()).padStart(2, "0");
  const randomPart = Math.floor(100000 + Math.random() * 900000).toString();
  return namePart + datePart + randomPart;
}
function checkoutStripeForPranicPurification(reqBody) {
  return new Promise(async (resolve, reject) => {
    try {
      let userData = {
        name: reqBody.name,
        email: reqBody.email,
        phoneNumber: reqBody.phoneNumber,
        address: reqBody.address ?? "",
        paymentStatus: "pending",
        price: reqBody.price,
        currency: reqBody.currency,
        courseStartDate: reqBody.courseStartDate || new Date("2027-01-07"),
        courseTimeDuration: reqBody.courseTimeDuration,
        month: reqBody.month || "January, 2027",
        paymentType: "stripe",
      };
      const pay = await paymentRepo.createPranicUserData(userData);
      const session = await stripe.checkout.sessions.create({
        payment_method_types: ["card"],
        line_items: [
          {
            price_data: {
              currency: reqBody.currency,
              unit_amount: reqBody.price * 100,
              product_data: {
                name: "Custom Payment",
              },
            },
            quantity: 1,
          },
        ],
        mode: "payment",
        success_url: process.env.STRIP_URL,
        cancel_url: process.env.STRIP_URL,
        customer_email: reqBody.email,
      });
      await paymentRepo.pranicPurificationUpdateById(pay._id, {
        paymentId: session.id,
      });
      return resolve({
        sessionId: session.id,
        payDbId: pay._id,
        url: session.url,
      });
    } catch (error) {
      return reject(error);
    }
  });
}
function checkoutStripeForPranicPurificationII(reqBody) {
  return new Promise(async (resolve, reject) => {
    try {
      let userData = {
        name: reqBody.name,
        email: reqBody.email,
        phoneNumber: reqBody.phoneNumber,
        address: reqBody.address ?? "",
        paymentStatus: "pending",
        price: reqBody.price,
        currency: reqBody.currency,
        courseStartDate: new Date("2026-05-15T00:00:00"),
        courseTimeDuration: "6.30 PM IST",
        paymentType: "stripe",
      };
      const pay = await paymentRepo.createPranicIIUserData(userData);
      const session = await stripe.checkout.sessions.create({
        payment_method_types: ["card"],
        line_items: [
          {
            price_data: {
              currency: reqBody.currency,
              unit_amount: reqBody.price * 100,
              product_data: {
                name: "Custom Payment",
              },
            },
            quantity: 1,
          },
        ],
        mode: "payment",
        success_url: process.env.STRIP_URL,
        cancel_url: process.env.STRIP_URL,
        customer_email: reqBody.email,
      });
      await paymentRepo.pranicPurificationIIUpdateById(pay._id, {
        paymentId: session.id,
      });
      return resolve({
        sessionId: session.id,
        payDbId: pay._id,
        url: session.url,
      });
    } catch (error) {
      return reject(error);
    }
  });
}
function getCouponCode(reqBody) {
  return new Promise(async (resolve, reject) => {
    try {
      const data = {
        slug: reqBody.slug,
        email: reqBody.email,
        isUsed: false,
      };
      const result = await paymentRepo.getCouponByEmail(data);
      return resolve({
        code: result ? result.code : "",
        id: result ? result._id : "",
      });
    } catch (error) {
      return reject(error);
    }
  });
}
function getRazorpayPaymentResultForPranarambha(
  razorpay_payment_id,
  razorpay_order_id,
  razorpay_signature,
  student,
  course,
  payDbId,
  reqAmount,
  reqCurrency,
  couponCodeId,
) {
  return new Promise(async (resolve, reject) => {
    try {
      const hmac = crypto.createHmac("sha256", razorpay.key_secret);
      hmac.update(razorpay_order_id + "|" + razorpay_payment_id);
      const generatedSignature = hmac.digest("hex");
      if (generatedSignature !== razorpay_signature) {
        return resolve({
          status: 400,
          result: { status: "failed", message: "Invalid signature" },
        });
      }
      const amount = reqAmount;
      const currency = reqCurrency;
      await paymentRepo.updatePranaArambhPaymentUserData(payDbId, {
        paymentId: razorpay_payment_id,
        amount: amount,
        currency: currency,
        paymentStatus: "paid",
      });
      if (
        couponCodeId !== undefined &&
        couponCodeId !== null &&
        couponCodeId !== ""
      ) {
        await paymentRepo.disableCouponCode(couponCodeId);
      }
      const studentDoc = await studentRepo.getStudentById(student);
      let updatedCourses = studentDoc.course.includes(course)
        ? studentDoc.course
        : [...studentDoc.course, course];
      await studentRepo.updateStudentCourse(student, updatedCourses);
      var date = new Date();
      let coursetitle = await courseRepo.getCourseById(course);
      const { firstName, email, password, phoneNumber } =
        await studentRepo.getStudentById(student);
      if (course == constants.COURSE.FOUNDATION_SPIRITUALITY) {
        await helper.completeFoundationOfSpiritualityMail({
          firstName,
          email,
          password,
        });
      } else {
        await helper.sendPranaArambhEmail({
          name: firstName,
          course: coursetitle,
          email: email,
          price: `${amount} ${currency}`,
          date: date.toString(),
          password: password,
        });
        // const wspMessage = {
        //   messaging_product: "whatsapp",
        //   to: phoneNumber,
        //   type: "template",
        //   template: {
        //     name: "prana_arambha",
        //     language: { code: "en" },
        //     components: [
        //       {
        //         type: "header",
        //         parameters: [
        //           {
        //             type: "text",
        //             text: firstName,
        //           },
        //         ],
        //       },
        //       {
        //         type: "body",
        //         parameters: [
        //           { type: "text", text: coursetitle },
        //           { type: "text", text: coursetitle },
        //           { type: "text", text: `${amount} ${currency}` },
        //           { type: "text", text: date.toString() },
        //           { type: "text", text: email },
        //           { type: "text", text: password },
        //         ],
        //       },
        //     ],
        //   },
        // };
        // axios
        //   .post(process.env.WHATSAPP_API_URL, wspMessage, {
        //     headers: {
        //       Authorization: `Bearer ${process.env.WHATSAPP_ACCESS_TOKEN}`,
        //       "Content-Type": "application/json",
        //     },
        //   })
        //   .then((response) => {
        //     console.log("WhatsApp message sent successfully:", response.data);
        //   })
        //   .catch((error) => {
        //     console.log("WhatsApp message error:", error.message);
        //   });
        const { paymentId } = paymentRepo.getPaymentDetailsById(payDbId);
        let filePath = path.join(
          __dirname,
          "..",
          "controller",
          constants.EMAIL_TEMPLATE.ADMIN_ORDER,
        );
        const source = fs.readFileSync(filePath, "utf-8").toString();
        let template = handlebars.compile(source);
        let htmlToSend = template({
          name: firstName,
          course: coursetitle,
          email: email,
          price: amount,
          payId: paymentId,
          currency: currency,
        });
        let mailOptions = {
          from: "Yoga Vidya School <info@yogavidyaschool.com>",
          to: "info@yogavidyaschool.com",
          subject: `Admin Purchase Confirmation - ${coursetitle}`,
          replyTo: "info@yogavidyaschool.com",
          html: htmlToSend,
        };
        transporter.sendMail(mailOptions, () => {});
      }
      return resolve({
        status: 200,
        result: {
          status: "success",
          paymentId: razorpay_payment_id,
          orderId: razorpay_order_id,
          amount: amount,
          currency: currency,
        },
      });
    } catch (error) {
      return reject(error);
    }
  });
}
function getPaymentResultPranicPurification(reqBody, req = null) {
  return new Promise(async (resolve, reject) => {
    try {
      const session = await stripe.checkout.sessions.retrieve(
        reqBody.pranicPurificationSessionId,
      );
      if (session.payment_status == "paid") {
        const user = await paymentRepo.updatePranicUserData(
          reqBody.payDbId,
          session.payment_intent,
          true,
        );
        const couponCode = generateCouponCode(user.name);
        const couponcodeData = {
          code: couponCode,
          slug: constants.SLUG.PRANA_ARAMBH,
          email: user.email,
          studentId: user._id,
        };
        // await paymentRepo.createCouponCodeData(couponcodeData);
        createPranicPurificationStudent(user, reqBody.password);
        helper.completePranicPurificationAutomationEmail(
          user,
          reqBody.password,
        );
        const clientData = req ? extractClientData(req) : {};
        paymentTrackingService.trackPranicPurificationPurchase(
          {
            paymentId: session.payment_intent,
            ...clientData,
          },
          user,
        );
        return resolve({
          status: 200,
          data: {
            status: "success",
            sessionId: reqBody.pranicPurificationSessionId,
            paymtId: session.payment_intent,
            amount: session.amount_total / 100,
            currency: session.currency,
          },
        });
      } else {
        await paymentRepo.updatePranicUserData(reqBody.payDbId, null, false);
        return resolve({
          status: 200,
          data: {
            status: "failed",
            sessionId: reqBody.pranicPurificationSessionId,
          },
        });
      }
    } catch (error) {
      return reject(error);
    }
  });
}
function getPaymentResultPranicPurificationII(reqBody, req = null) {
  return new Promise(async (resolve, reject) => {
    try {
      const session = await stripe.checkout.sessions.retrieve(
        reqBody.pranicPurificationSessionId,
      );
      if (session.payment_status == "paid") {
        const user = await paymentRepo.updatePranicIIUserData(
          reqBody.payDbId,
          session.payment_intent,
          true,
        );
        const couponCode = generateCouponCode(user.name);
        const couponcodeData = {
          code: couponCode,
          slug: constants.SLUG.PRANA_ARAMBH,
          email: user.email,
          studentId: user._id,
        };
        // await paymentRepo.createCouponCodeData(couponcodeData);
        createPranicPurificationIIStudent(user, reqBody.password);
        helper.completePranicPurificationIIAutomationEmail(
          user,
          reqBody.password,
        );
        const clientData = req ? extractClientData(req) : {};
        paymentTrackingService.trackPranicPurificationIIPurchase(
          {
            paymentId: session.payment_intent,
            ...clientData,
          },
          user,
        );
        return resolve({
          status: 200,
          data: {
            status: "success",
            sessionId: reqBody.pranicPurificationSessionId,
            paymtId: session.payment_intent,
            amount: session.amount_total / 100,
            currency: session.currency,
          },
        });
      } else {
        await paymentRepo.updatePranicIIUserData(reqBody.payDbId, null, false);
        return resolve({
          status: 200,
          data: {
            status: "failed",
            sessionId: reqBody.pranicPurificationSessionId,
          },
        });
      }
    } catch (error) {
      return reject(error);
    }
  });
}
function disableCouponCode(reqBody) {
  return new Promise(async (resolve, reject) => {
    try {
      const result = await paymentRepo.disableCouponCode(reqBody.id);
      return resolve(1);
    } catch (error) {
      return reject(error);
    }
  });
}
/**
 * Build the 200 TTC payment document payload; remaining-balance checkouts
 * (`reqBody.id`) inherit the original booking's batch `month`, while new
 * checkouts omit `month` when unspecified so the schema default applies.
 */
async function build200TTCUserData(reqBody, paymentType, currency, price) {
  let month = reqBody.month;
  if (reqBody.id && mongoose.Types.ObjectId.isValid(reqBody.id)) {
    const existingPayment = await paymentRepo.getPaymentDetailsById(reqBody.id);
    if (existingPayment?.month) {
      month = existingPayment.month;
    }
  }
  return {
    name: reqBody.name,
    email: reqBody.email,
    phoneNumber: reqBody.phoneNumber,
    package: reqBody.package,
    room: reqBody.room,
    dueAmount: reqBody.id ? 0 : reqBody.dueAmount,
    currency,
    price,
    courseStartDate: reqBody.courseStartDate,
    courseTimeDuration: reqBody.courseTimeDuration,
    paymentType,
    ...(month && { month }),
  };
}
function checkoutRazorpayFor200TTC(reqBody) {
  return new Promise(async (resolve, reject) => {
    try {
      const userData = await build200TTCUserData(
        reqBody,
        "razorpay",
        reqBody.currency,
        reqBody.price,
      );
      let pay = await paymentRepo.create200TTCData(userData);
      const amountInSubunits = reqBody.price * 100;
      const options = {
        amount: amountInSubunits,
        currency: reqBody.currency,
        receipt: `200TTC_${pay._id}`,
        payment_capture: 1,
      };
      const order = await razorpay.orders.create(options);
      await paymentRepo.update200ttcPayment({ paymentId: order.id }, pay._id);
      return resolve({
        orderId: order.id,
        razorpayKey: process.env.RAZORPAY_KEY_ID,
        payDbId: pay._id,
        amount: amountInSubunits,
      });
    } catch (error) {
      return reject(error);
    }
  });
}
function getRazorPaymentResult200TTC(reqBody, req = null) {
  return new Promise(async (resolve, reject) => {
    try {
      const hmac = crypto.createHmac("sha256", razorpay.key_secret);
      hmac.update(reqBody.razorpayOrderId + "|" + reqBody.razorpayPaymentId);
      const generatedSignature = hmac.digest("hex");
      if (generatedSignature === reqBody.razorpaySignature) {
        const user = await paymentRepo.update200TTCata(
          reqBody.payDbId,
          reqBody.razorpayPaymentId,
          true,
          reqBody.installment,
          reqBody.dueAmnt,
        );
        await savePranaArambhOn200TTC(user, reqBody);
        await helper.send200TTCInstalmentEmail(user, reqBody);
        const clientData = req ? extractClientData(req) : {};
        paymentTrackingService.track200TTCPurchase(
          {
            paymentId: reqBody.razorpayPaymentId,
            ...clientData,
          },
          user,
        );
        return resolve({
          amount: +user.price,
          currency: user.currency,
        });
      } else {
        await paymentRepo.updatePranicUserData(reqBody.payDbId, null, false);
        return reject("Payment verification failed");
      }
    } catch (error) {
      return reject(error);
    }
  });
}
function checkoutStripeFor200TTC(reqBody) {
  return new Promise(async (resolve, reject) => {
    try {
      const userData = await build200TTCUserData(
        reqBody,
        "stripe",
        reqBody.currency,
        reqBody.price,
      );
      let pay = await paymentRepo.create200TTCData(userData);
      const session = await stripe.checkout.sessions.create({
        payment_method_types: ["card"],
        line_items: [
          {
            price_data: {
              currency: reqBody.currency,
              unit_amount: reqBody.price * 100,
              product_data: {
                name: "Custom Payment",
              },
            },
            quantity: 1,
          },
        ],
        mode: "payment",
        success_url: process.env.STRIP_URL,
        cancel_url: process.env.STRIP_URL,
        customer_email: reqBody.email,
      });
      await paymentRepo.update200ttcPayment({ paymentId: session.id }, pay._id);
      return resolve({
        sessionId: session.id,
        payDbId: pay._id,
        url: session.url,
      });
    } catch (error) {
      return reject(error);
    }
  });
}
function checkoutPaypalFor200TTC(reqBody) {
  return new Promise(async (resolve, reject) => {
    try {
      const currency = PAYPAL_CURRENCY;
      const amount = formatPayPalAmount(reqBody.price);
      const userData = await build200TTCUserData(
        reqBody,
        "paypal",
        currency,
        amount,
      );
      let pay = await paymentRepo.create200TTCData(userData);

      const requestId = reqBody.id
        ? `200TTC-rem-${pay._id}-${Date.now()}`
        : `200TTC-create-${pay._id}-${Date.now()}`;

      const order = await callPayPal(
        "post",
        "/v2/checkout/orders",
        {
          intent: "CAPTURE",
          purchase_units: [
            {
              reference_id: `200TTC_${pay._id}`,
              custom_id: String(pay._id),
              description: reqBody.id
                ? "200 Hours Yoga TTC Payment - Remaining Balance"
                : "200 Hours Yoga TTC Payment",
              amount: {
                currency_code: currency,
                value: amount,
              },
            },
          ],
          application_context: {
            brand_name: "Yoga Vidya School",
            shipping_preference: "NO_SHIPPING",
            user_action: "PAY_NOW",
            return_url: getPayPalRedirectUrl("/confirmation"),
            cancel_url: getPayPalRedirectUrl(
              "/checkout/200-hours-yoga-teacher-training-online",
            ),
          },
        },
        requestId,
      );

      const approvalUrl = getPayPalApproveUrl(order);
      if (!order.id || !approvalUrl) {
        console.error("PayPal Order Response missing approvalUrl:", order);
        throw new Error("PayPal approval URL was not returned");
      }

      await paymentRepo.update200ttcPayment({ paymentId: order.id }, pay._id);
      return resolve({
        orderId: order.id,
        payDbId: pay._id,
        approvalUrl,
      });
    } catch (error) {
      return reject(error);
    }
  });
}

function getPaypalPaymentResult200TTC(reqBody, req = null) {
  return new Promise(async (resolve, reject) => {
    try {
      const payDbId = reqBody.payDbId;
      const paypalOrderId = reqBody.paypalOrderId;
      const paymentDetails = await paymentRepo.getPaymentDetailsById(payDbId);
      if (!paymentDetails) {
        return resolve({
          status: 404,
          data: { status: "failed", message: "Payment record not found" },
        });
      }
      if (paymentDetails.paymentStatus === "paid") {
        return resolve({
          status: 200,
          data: {
            status: "success",
            paymtId: paymentDetails.paymentId,
            amount: Number(paymentDetails.price || 0),
            currency: paymentDetails.currency,
          },
        });
      }
      if (paymentDetails.paymentId !== paypalOrderId) {
        return resolve({
          status: 400,
          data: { status: "failed", message: "PayPal order mismatch" },
        });
      }

      const order = await getPayPalOrder(paypalOrderId);
      if (order.status === "COMPLETED") {
        const returnData = await completePayPal200TTCPayment(
          order,
          reqBody,
          req,
        );
        return resolve(returnData);
      }
      if (order.status !== "APPROVED") {
        return resolve({
          status: 200,
          data: { status: "failed", paypalOrderId },
        });
      }

      const capturedOrder = await capturePayPalOrder(paypalOrderId, payDbId);
      const returnData = await completePayPal200TTCPayment(
        capturedOrder,
        reqBody,
        req,
      );
      return resolve(returnData);
    } catch (error) {
      return reject(error);
    }
  });
}
function getStripePaymentResult200TTC(reqBody, req = null) {
  return new Promise(async (resolve, reject) => {
    try {
      const session = await stripe.checkout.sessions.retrieve(
        reqBody.sessionId,
      );
      if (session.payment_status == "paid") {
        const user = await paymentRepo.update200TTCata(
          reqBody.payDbId,
          session.payment_intent,
          true,
          reqBody.installment,
          reqBody.dueAmnt,
        );
        await savePranaArambhOn200TTC(user, reqBody);
        await helper.send200TTCInstalmentEmail(user, reqBody);
        const clientData = req ? extractClientData(req) : {};
        paymentTrackingService.track200TTCPurchase(
          {
            paymentId: session.payment_intent,
            ...clientData,
          },
          user,
        );
        return resolve({
          status: 200,
          data: {
            status: "success",
            paymtId: session.payment_intent,
            amount: session.amount_total / 100,
            currency: session.currency,
          },
        });
      } else {
        await paymentRepo.updatePranicUserData(reqBody.payDbId, null, false);
        return resolve({
          status: 200,
          data: {
            status: "failed",
            sessionId: reqBody.pranicPurificationSessionId,
          },
        });
      }
    } catch (error) {
      return reject(error);
    }
  });
}
function savePranaArambhOn200TTC(user, reqBody) {
  return new Promise(async (resolve, reject) => {
    let studentData;
    try {
      // A 30% deposit now creates the login, so the balance payment must not
      // create a second one: reuse it and mail the password they already have.
      const existingStudent = await studentRepo.getStudentBy200TTCOnline(
        user.email,
        user.name,
      );
      if (
        existingStudent &&
        existingStudent.password &&
        existingStudent.isActive &&
        !existingStudent.isDeleted
      ) {
        reqBody.password = existingStudent.password;
        return resolve(1);
      }
      if (user.phoneNumber == "N/A") {
        studentData = {
          email: user.email,
          firstName: user.name,
          isActive: true,
          password: reqBody.password,
          course: [
            constants.COURSE.TWO_THOUSANDS_TTC,
            constants.COURSE.PRANA_ARAMBHA,
            constants.COURSE.BREATCH_DTOX,
          ],
          source: `200TTC_${user._id}_November, 2026`,
          paymentCourseId: constants.COURSE.TWO_THOUSANDS_TTC,
        };
      } else {
        studentData = {
          email: user.email,
          firstName: user.name,
          isActive: true,
          password: reqBody.password,
          phoneNumber: user.phoneNumber,
          course: [
            constants.COURSE.TWO_THOUSANDS_TTC,
            constants.COURSE.PRANA_ARAMBHA,
            constants.COURSE.BREATCH_DTOX,
          ],
          source: `200TTC_${user._id}_November, 2026`,
          paymentCourseId: constants.COURSE.TWO_THOUSANDS_TTC,
        };
      }
      await studentRepo.createStudent(studentData);
      return resolve(1);
    } catch (error) {
      return reject(error);
    }
  });
}
function secondInstallmentPaymentMail() {
  return new Promise(async (resolve, reject) => {
    try {
      // 2nd installment reminder emails for 200 TTC are disabled.
      // Remove this early return to re-enable them.
      return resolve(0);
      // eslint-disable-next-line no-unreachable
      const today = new Date();
      const Fortnight = new Date();
      Fortnight.setDate(today.getDate() - 14);
      const threeWeeks = new Date();
      threeWeeks.setDate(today.getDate() - 21);
      const paymentData = await paymentRepo.secondInstallmentPaymentMail(
        threeWeeks,
        Fortnight,
      );
      for (const obj of paymentData) {
        const mailData = {
          replacements: {
            NAME: obj.name,
            AMOUNT: obj.dueAmount,
            COURSE: "200 Hours Yoga TTC",
            LINK:
              process.env.MAIN_URL +
              `/checkout/200-hours-yoga-teacher-training-online?id=${obj._id}`,
          },
          mailTo: obj.email,
          contentPath: constants.EMAIL_TEMPLATE.SECOND_INSTALLMENT,
          subject: "200 Hours Yoga TTC Second Installment Payment",
        };
        sendMail.createContent(mailData);
      }
      resolve(1);
    } catch (error) {
      return reject(error);
    }
  });
}
function getPaymentDetailsById(id) {
  return new Promise(async (resolve, reject) => {
    try {
      const paymentDetails = await paymentRepo.getPaymentDetailsById(id);
      resolve(paymentDetails);
    } catch (error) {
      return reject(error);
    }
  });
}
function checkoutRazorpayRishikesh(reqBody) {
  return new Promise(async (resolve, reject) => {
    try {
      reqBody.paymentType = "razorpay";
      let pay = await paymentRepo.createRishikeshData(reqBody);
      const amountInSubunits = reqBody.price * 100;
      const options = {
        amount: amountInSubunits,
        currency: reqBody.currency,
        receipt: `rishikesh_${reqBody.hour}_${pay._id}`,
        payment_capture: 1,
      };
      const order = await razorpay.orders.create(options);
      await paymentRepo.rishikeshUpdateById(pay._id, {
        paymentId: order.id,
      });
      return resolve({
        orderId: order.id,
        razorpayKey: process.env.RAZORPAY_KEY_ID,
        payDbId: pay._id,
        amount: amountInSubunits,
      });
    } catch (error) {
      return reject(error);
    }
  });
}
function getRazorPaymentResultRishikesh(reqBody, req = null) {
  return new Promise(async (resolve, reject) => {
    try {
      const hmac = crypto.createHmac("sha256", razorpay.key_secret);
      hmac.update(reqBody.razorpayOrderId + "|" + reqBody.razorpayPaymentId);
      const generatedSignature = hmac.digest("hex");
      if (generatedSignature === reqBody.razorpaySignature) {
        const user = await paymentRepo.updateRishikeshStudentData(
          reqBody.payDbId,
          reqBody.razorpayPaymentId,
          true,
        );
        await helper.sendRishikeshCourseEmail(user);
        const clientData = req ? extractClientData(req) : {};
        paymentTrackingService.trackRishikeshPurchase(
          {
            paymentId: reqBody.razorpayPaymentId,
            ...clientData,
          },
          user,
        );
        return resolve({
          amount: +user.price,
          currency: user.currency,
        });
      } else {
        await paymentRepo.updateRishikeshStudentData(
          reqBody.payDbId,
          null,
          false,
        );
        return reject("Payment verification failed");
      }
    } catch (error) {
      return reject(error);
    }
  });
}
function checkoutStripeForRishikesh(reqBody) {
  return new Promise(async (resolve, reject) => {
    try {
      reqBody.paymentType = "stripe";
      let pay = await paymentRepo.createRishikeshData(reqBody);
      const session = await stripe.checkout.sessions.create({
        payment_method_types: ["card"],
        line_items: [
          {
            price_data: {
              currency: reqBody.currency,
              unit_amount: reqBody.price * 100,
              product_data: {
                name: "Custom Payment",
              },
            },
            quantity: 1,
          },
        ],
        mode: "payment",
        success_url: process.env.STRIP_URL,
        cancel_url: process.env.STRIP_URL,
        customer_email: reqBody.email,
      });
      await paymentRepo.rishikeshUpdateById(pay._id, {
        paymentId: session.id,
      });
      return resolve({
        sessionId: session.id,
        payDbId: pay._id,
        url: session.url,
      });
    } catch (error) {
      return reject(error);
    }
  });
}
function getStripePaymentResultRishikesh(reqBody, req = null) {
  return new Promise(async (resolve, reject) => {
    try {
      const session = await stripe.checkout.sessions.retrieve(
        reqBody.sessionId,
      );
      if (session.payment_status == "paid") {
        const user = await paymentRepo.updateRishikeshStudentData(
          reqBody.payDbId,
          session.payment_intent,
          true,
        );
        await helper.sendRishikeshCourseEmail(user);
        const clientData = req ? extractClientData(req) : {};
        paymentTrackingService.trackRishikeshPurchase(
          {
            paymentId: session.payment_intent,
            ...clientData,
          },
          user,
        );
        return resolve({
          status: 200,
          data: {
            status: "success",
            paymtId: session.payment_intent,
            amount: session.amount_total / 100,
            currency: session.currency,
          },
        });
      } else {
        await paymentRepo.updateRishikeshStudentData(
          reqBody.payDbId,
          null,
          false,
        );
        return resolve({
          status: 200,
          data: {
            status: "failed",
            sessionId: reqBody.pranicPurificationSessionId,
          },
        });
      }
    } catch (error) {
      return reject(error);
    }
  });
}
// ─── Mysore TTC Razorpay & Stripe ───────────────────────────────────────
function checkoutRazorpayMysoreTTC(reqBody) {
  return new Promise(async (resolve, reject) => {
    try {
      reqBody.paymentType = "razorpay";
      let pay = await paymentRepo.createMysoreTTCData(reqBody);
      const amountInSubunits = reqBody.price * 100;
      const options = {
        amount: amountInSubunits,
        currency: reqBody.currency,
        receipt: `mysore_${reqBody.hour}_${pay._id}`,
        payment_capture: 1,
      };
      const order = await razorpay.orders.create(options);
      await paymentRepo.mysoreTTCUpdateById(pay._id, {
        paymentId: order.id,
      });
      return resolve({
        orderId: order.id,
        razorpayKey: process.env.RAZORPAY_KEY_ID,
        payDbId: pay._id,
        amount: amountInSubunits,
      });
    } catch (error) {
      return reject(error);
    }
  });
}
function getRazorPaymentResultMysoreTTC(reqBody, req = null) {
  return new Promise(async (resolve, reject) => {
    try {
      const hmac = crypto.createHmac("sha256", razorpay.key_secret);
      hmac.update(reqBody.razorpayOrderId + "|" + reqBody.razorpayPaymentId);
      const generatedSignature = hmac.digest("hex");
      if (generatedSignature === reqBody.razorpaySignature) {
        const user = await paymentRepo.updateMysoreTTCStudentData(
          reqBody.payDbId,
          reqBody.razorpayPaymentId,
          true,
        );
        await helper.sendMysoreTTCCourseEmail(user);
        const clientData = req ? extractClientData(req) : {};
        if (paymentTrackingService.trackMysoreTTCPurchase) {
          paymentTrackingService.trackMysoreTTCPurchase(
            {
              paymentId: reqBody.razorpayPaymentId,
              ...clientData,
            },
            user,
          );
        }
        return resolve({
          amount: +user.price,
          currency: user.currency,
        });
      } else {
        await paymentRepo.updateMysoreTTCStudentData(
          reqBody.payDbId,
          null,
          false,
        );
        return reject("Payment verification failed");
      }
    } catch (error) {
      return reject(error);
    }
  });
}
function checkoutStripeForMysoreTTC(reqBody) {
  return new Promise(async (resolve, reject) => {
    try {
      reqBody.paymentType = "stripe";
      let pay = await paymentRepo.createMysoreTTCData(reqBody);
      const session = await stripe.checkout.sessions.create({
        payment_method_types: ["card"],
        line_items: [
          {
            price_data: {
              currency: reqBody.currency,
              unit_amount: reqBody.price * 100,
              product_data: {
                name: "Custom Payment",
              },
            },
            quantity: 1,
          },
        ],
        mode: "payment",
        success_url: process.env.STRIP_URL,
        cancel_url: process.env.STRIP_URL,
        customer_email: reqBody.email,
      });
      await paymentRepo.mysoreTTCUpdateById(pay._id, {
        paymentId: session.id,
      });
      return resolve({
        sessionId: session.id,
        payDbId: pay._id,
        url: session.url,
      });
    } catch (error) {
      return reject(error);
    }
  });
}
function getStripePaymentResultMysoreTTC(reqBody, req = null) {
  return new Promise(async (resolve, reject) => {
    try {
      const session = await stripe.checkout.sessions.retrieve(
        reqBody.sessionId,
      );
      if (session.payment_status == "paid") {
        const user = await paymentRepo.updateMysoreTTCStudentData(
          reqBody.payDbId,
          session.payment_intent,
          true,
        );
        await helper.sendMysoreTTCCourseEmail(user);
        const clientData = req ? extractClientData(req) : {};
        if (paymentTrackingService.trackMysoreTTCPurchase) {
          paymentTrackingService.trackMysoreTTCPurchase(
            {
              paymentId: session.payment_intent,
              ...clientData,
            },
            user,
          );
        }
        return resolve({
          status: 200,
          data: {
            status: "success",
            paymtId: session.payment_intent,
            amount: session.amount_total / 100,
            currency: session.currency,
          },
        });
      } else {
        await paymentRepo.updateMysoreTTCStudentData(
          reqBody.payDbId,
          null,
          false,
        );
        return resolve({
          status: 200,
          data: {
            status: "failed",
            sessionId: reqBody.sessionId,
          },
        });
      }
    } catch (error) {
      return reject(error);
    }
  });
}
function updatePaymentId200ttc(reqBody) {
  return new Promise(async (resolve, reject) => {
    try {
      let data;
      if (reqBody.isRazorPay) {
        data = {
          paymentId: reqBody.paymentId,
          orderId: reqBody.orderId,
        };
      } else {
        data = {
          paymentId: reqBody.paymentId,
        };
      }
      await paymentRepo.update200ttcPayment(data, reqBody.id);
      return resolve({
        status: 200,
        status: "success",
      });
    } catch (error) {
      return reject(error);
    }
  });
}
function updatePaymentStatusForcefully(recordsToRecheck = null) {
  return new Promise(async (resolve, reject) => {
    try {
      const now = new Date();
      const fiveMinutesAhead = new Date(now.getTime() - 1 * 60 * 1000);
      const tenMinutesAhead = new Date(now.getTime() - 10 * 60 * 1000);
      // recordsToRecheck: records handed in by the payment reconcile cron;
      // otherwise the usual time-window query.
      const paymentData = Array.isArray(recordsToRecheck)
        ? recordsToRecheck
        : await paymentRepo.updatePaymentStatusForcefully(
            tenMinutesAhead.toISOString(),
            fiveMinutesAhead.toISOString(),
          );
      for (const obj of paymentData) {
        // One failing record must not stop the rest of this run.
        try {
          if (obj.paymentType == "stripe") {
            const session = await stripe.checkout.sessions.retrieve(
              obj.paymentId,
            );
            if (
              session.payment_status == "paid" &&
              obj.paymentStatus == "pending"
            ) {
              await paymentRepo.update200ttcPayment(
                { paymentStatus: "paid", isPaymentCheck: true },
                obj._id,
              );
              const reqBody = {
                password: helper.genratePass(6),
                installment: "2nd",
              };
              await savePranaArambhOn200TTC(obj, reqBody);
              await helper.send200TTCInstalmentEmail(obj, reqBody);
              // Track purchase event with Meta Conversions API
              paymentTrackingService.track200TTCPurchase(
                {
                  paymentId: session.payment_intent,
                  clientIp: "",
                  userAgent: "",
                  fbc: "",
                  fbp: "",
                },
                {
                  email: obj.email,
                  phoneNumber: obj.phoneNumber,
                  name: obj.name,
                  price: obj.price,
                  currency: obj.currency,
                },
              );
            } else {
              await paymentRepo.update200ttcPayment(
                { isPaymentCheck: true },
                obj._id,
              );
              await helper.complete200TTCEmail(obj);
            }
          } else if (obj.paymentType == "paypal") {
            // Per-record try/catch: one failing PayPal call must not abort the
            // loop and leave every later record in this window unchecked.
            try {
              if (!obj.paymentId) {
                await paymentRepo.update200ttcPayment(
                  { isPaymentCheck: true },
                  obj._id,
                );
                await helper.complete200TTCEmail(obj);
                continue;
              }
              const reqBody = {
                payDbId: obj._id,
                paypalOrderId: obj.paymentId,
                // Keep the record's real installment/balance instead of forcing
                // "2nd"/0, which wiped the due amount of 1st-installment payers.
                ...build200TTCPayPalReconcileBody(obj),
              };
              const order = await getPayPalOrder(obj.paymentId);
              if (order.status === "APPROVED") {
                const capturedOrder = await capturePayPalOrder(
                  obj.paymentId,
                  obj._id,
                );
                await completePayPal200TTCPayment(capturedOrder, reqBody, null);
                await paymentRepo.update200ttcPayment(
                  { isPaymentCheck: true },
                  obj._id,
                );
              } else if (order.status === "COMPLETED") {
                await completePayPal200TTCPayment(order, reqBody, null);
                await paymentRepo.update200ttcPayment(
                  { isPaymentCheck: true },
                  obj._id,
                );
              } else {
                await paymentRepo.update200ttcPayment(
                  { isPaymentCheck: true },
                  obj._id,
                );
                await helper.complete200TTCEmail(obj);
              }
            } catch (err) {
              console.error("Error in updatePaymentStatusForcefully PayPal:", err);
            }
          } else {
            const payments = await razorpay.orders.fetchPayments(obj.paymentId);
            if (
              payments.items &&
              payments.items.length > 0 &&
              obj.paymentStatus == "pending"
            ) {
              const payment =
                payments.items.find((p) => p.status === "captured") ||
                payments.items[0];
              if (payment.status === "captured") {
                const generatedSignature = crypto
                  .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
                  .update(obj.paymentId + "|" + payment.id)
                  .digest("hex");
                if (
                  generatedSignature === payment.signature ||
                  !payment.signature
                ) {
                  await paymentRepo.update200ttcPayment(
                    { paymentStatus: "paid", isPaymentCheck: true },
                    obj._id,
                  );
                  const reqBody = {
                    password: helper.genratePass(6),
                    installment: "2nd",
                  };
                  await savePranaArambhOn200TTC(obj, reqBody);
                  await helper.send200TTCInstalmentEmail(obj, reqBody);
                  // Track purchase event with Meta Conversions API
                  paymentTrackingService.track200TTCPurchase(
                    {
                      paymentId: payment.id,
                      clientIp: "",
                      userAgent: "",
                      fbc: "",
                      fbp: "",
                    },
                    {
                      email: obj.email,
                      phoneNumber: obj.phoneNumber,
                      name: obj.name,
                      price: obj.price,
                      currency: obj.currency,
                    },
                  );
                }
              }
            } else {
              await paymentRepo.update200ttcPayment(
                { isPaymentCheck: true },
                obj._id,
              );
              await helper.complete200TTCEmail(obj);
            }
          }
        } catch (err) {
          console.error(
            `[cron] updatePaymentStatusForcefully failed for record ${obj?._id}:`,
            err?.message || err,
          );
        }
      }
      resolve(1);
    } catch (error) {
      return reject(error);
    }
  });
}
function checkoutRazorpayNewSwarSadhana(reqBody) {
  return new Promise(async (resolve, reject) => {
    try {
      const { price, userId, currency } = reqBody;
      const paymentData = {
        price,
        userId,
        currency,
      };
      const pay = await paymentRepo.webinnerUpdateById(paymentData.userId, {
        priceId: paymentData.priceId,
      });
      const options = {
        amount: price * 100,
        currency: currency,
        receipt: "swara_" + Date.now(),
        payment_capture: 1,
      };
      const order = await razorpay.orders.create(options);
      await paymentRepo.webinnerUpdateById(paymentData.userId, {
        paymentId: order.id,
      });
      resolve({
        success: true,
        orderId: order.id,
        razorpayKeyId: process.env.RAZORPAY_KEY_ID,
        payDbId: pay._id,
        amount: order.amount,
        currency: order.currency,
      });
    } catch (error) {
      return reject(error);
    }
  });
}
async function markSwaraSadhanaCheckedAndRemind(obj) {
  await paymentRepo.webinnerUpdateById(obj._id, { isPaymentCheck: true });
  await helper.completeSwaraSadhanaEmail(obj);
}

async function markSwaraSadhanaPaidAndNotify(obj) {
  await paymentRepo.webinnerUpdateById(obj._id, {
    paymentStatus: "paid",
    isPaymentCheck: true,
    refferalCode: "swarayoga@prashantji",
  });
  await helper.sendSwaraSadhnaEmail(
    {
      name: obj.name,
      webinar: obj.webinar,
      email: obj.email,
      password: obj.password,
    },
    obj.email,
  );
}

async function processSwaraSadhanaStripe(obj) {
  if (!obj.paymentId) {
    return markSwaraSadhanaCheckedAndRemind(obj);
  }
  const session = await stripe.checkout.sessions.retrieve(obj.paymentId);
  if (session.payment_status == "paid") {
    return markSwaraSadhanaPaidAndNotify(obj);
  }
  return markSwaraSadhanaCheckedAndRemind(obj);
}

async function processSwaraSadhanaPayPal(obj) {
  if (!obj.paymentId) {
    return markSwaraSadhanaCheckedAndRemind(obj);
  }
  const reqBody = {
    payDbId: obj._id,
    paypalOrderId: obj.paymentId,
    isPaymentCheck: true,
  };
  const order = await getPayPalOrder(obj.paymentId);
  if (order.status === "APPROVED") {
    const capturedOrder = await captureSwaraSadhanaPayPalOrder(
      obj.paymentId,
      obj._id,
    );
    return completePayPalSwaraSadhanaPayment(capturedOrder, reqBody, null);
  }
  if (order.status === "COMPLETED") {
    return completePayPalSwaraSadhanaPayment(order, reqBody, null);
  }
  return markSwaraSadhanaCheckedAndRemind(obj);
}

async function processSwaraSadhanaRazorpay(obj) {
  if (!obj.paymentId) {
    return markSwaraSadhanaCheckedAndRemind(obj);
  }
  const payments = await razorpay.orders.fetchPayments(obj.paymentId);
  if (!payments.items || payments.items.length === 0) {
    return markSwaraSadhanaCheckedAndRemind(obj);
  }
  const payment =
    payments.items.find((p) => p.status === "captured") || payments.items[0];
  if (payment.status !== "captured") {
    return markSwaraSadhanaCheckedAndRemind(obj);
  }
  const generatedSignature = crypto
    .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
    .update(obj.paymentId + "|" + payment.id)
    .digest("hex");
  if (generatedSignature === payment.signature || !payment.signature) {
    return markSwaraSadhanaPaidAndNotify(obj);
  }
}

function updateSwaraSadhanaPaymentStatusForcefully(recordsToRecheck = null) {
  return new Promise(async (resolve, reject) => {
    try {
      const now = new Date();
      const fiveMinutesAhead = new Date(now.getTime() - 3 * 60 * 1000);
      const tenMinutesAhead = new Date(now.getTime() - 10 * 60 * 1000);
      // recordsToRecheck: records handed in by the payment reconcile cron;
      // otherwise the usual time-window query.
      const paymentData = Array.isArray(recordsToRecheck)
        ? recordsToRecheck
        : await paymentRepo.updateSwaraSadhanaPaymentStatusForcefully(
            tenMinutesAhead.toISOString(),
            fiveMinutesAhead.toISOString(),
          );
      for (const obj of paymentData) {
        try {
          if (obj.paymentType == "stripe") {
            await processSwaraSadhanaStripe(obj);
          } else if (obj.paymentType == "paypal") {
            await processSwaraSadhanaPayPal(obj);
          } else if (obj.paymentType == "razorpay" || !obj.paymentType) {
            await processSwaraSadhanaRazorpay(obj);
          }
        } catch (err) {
          console.error(
            `Error in updateSwaraSadhanaPaymentStatusForcefully (${obj.paymentType || "razorpay"}):`,
            err,
          );
        }
      }
      resolve(1);
    } catch (error) {
      return reject(error);
    }
  });
}
function checkoutSwarSadhanaStripe(reqBody) {
  return new Promise(async (resolve, reject) => {
    try {
      let paymentData = {
        priceId: reqBody.priceId,
        userId: reqBody.userId,
      };
      const pay = await paymentRepo.webinnerUpdateById(paymentData.userId, {
        priceId: paymentData.priceId,
      });
      const session = await stripe.checkout.sessions.create({
        payment_method_types: ["card"],
        line_items: [
          {
            price: reqBody.priceId,
            quantity: 1,
          },
        ],
        mode: "payment",
        success_url: process.env.STRIP_URL,
        cancel_url: process.env.STRIP_URL,
        customer_email: reqBody.custEmail,
      });
      await paymentRepo.webinnerUpdateById(paymentData.userId, {
        paymentId: session.id,
      });
      resolve({
        sessionId: session.id,
        payDbId: pay._id,
        url: session.url,
      });
    } catch (error) {
      return reject(error);
    }
  });
}
function checkoutRazorpayForLiveClasses(reqBody) {
  return new Promise(async (resolve, reject) => {
    try {
      const paymentData = {
        name: reqBody.name,
        email: reqBody.email,
        phone: reqBody.phone,
        currency: reqBody.currency,
        price: reqBody.price,
        paymentStatus: "pending",
        courses: reqBody.courses,
        paymentType: "razorpay",
      };
      const pay = await studentRepo.createLiveClassData(paymentData);
      const order = await razorpay.orders.create({
        amount: reqBody.price * 100,
        currency: reqBody.currency,
        receipt: `LiveClass_${pay._id}`,
        notes: { dbId: pay._id.toString() },
      });
      await paymentRepo.liveCourseUpdateById(pay._id, {
        paymentId: order.id,
      });
      resolve({
        key: process.env.RAZORPAY_KEY_ID,
        orderId: order.id,
        payDbId: pay._id,
      });
    } catch (error) {
      return reject(error);
    }
  });
}
function checkoutStripeForLiveClasses(reqBody) {
  return new Promise(async (resolve, reject) => {
    try {
      let paymentData = {
        name: reqBody.name,
        email: reqBody.email,
        paymentStatus: "pending",
        price: reqBody.price,
        currency: reqBody.currency,
        phone: reqBody.phone,
        courses: reqBody.courses,
        paymentType: "stripe",
      };
      const pay = await studentRepo.createLiveClassData(paymentData);
      const session = await stripe.checkout.sessions.create({
        payment_method_types: ["card"],
        line_items: [
          {
            price_data: {
              currency: reqBody.currency,
              unit_amount: reqBody.price * 100,
              product_data: {
                name: "Custom Payment",
              },
            },
            quantity: 1,
          },
        ],
        mode: "payment",
        success_url: process.env.STRIP_URL,
        cancel_url: process.env.STRIP_URL,
        customer_email: reqBody.email,
      });
      await paymentRepo.liveCourseUpdateById(pay._id, {
        paymentId: session.id,
      });
      resolve({
        sessionId: session.id,
        payDbId: pay._id,
        url: session.url,
      });
    } catch (error) {
      return reject(error);
    }
  });
}

// ─── Live Classes PayPal ────────────────────────────────────────────────

function checkoutPaypalForLiveClasses(reqBody) {
  return new Promise(async (resolve, reject) => {
    try {
      const currency = PAYPAL_CURRENCY;
      const amount = formatPayPalAmount(reqBody.price);
      let paymentData = {
        name: reqBody.name,
        email: reqBody.email,
        paymentStatus: "pending",
        price: amount,
        currency: currency,
        phone: reqBody.phone,
        courses: reqBody.courses,
        paymentType: "paypal",
      };
      const pay = await studentRepo.createLiveClassData(paymentData);
      const order = await callPayPal(
        "post",
        "/v2/checkout/orders",
        {
          intent: "CAPTURE",
          purchase_units: [
            {
              reference_id: `LiveClass_${pay._id}`,
              custom_id: String(pay._id),
              description: "Live Yoga Classes Payment",
              amount: {
                currency_code: currency,
                value: amount,
              },
            },
          ],
          application_context: {
            brand_name: "Yoga Vidya School",
            shipping_preference: "NO_SHIPPING",
            user_action: "PAY_NOW",
            return_url: getPayPalRedirectUrl("/confirmation"),
            cancel_url: getPayPalRedirectUrl("/proceed-payment"),
          },
        },
        `LiveClass-create-${pay._id}`,
      );

      const approvalUrl = getPayPalApproveUrl(order);
      if (!order.id || !approvalUrl) {
        throw new Error("PayPal approval URL was not returned");
      }

      await paymentRepo.liveCourseUpdateById(pay._id, {
        paymentId: order.id,
      });
      return resolve({
        orderId: order.id,
        payDbId: pay._id,
        approvalUrl,
      });
    } catch (error) {
      return reject(error);
    }
  });
}

async function completePayPalLiveClassesPayment(order, reqBody, req) {
  const capture = getPayPalCapture(order);
  if (!capture || capture.status !== "COMPLETED") {
    throw new Error("PayPal payment was not completed");
  }

  const onlineData = await paymentRepo.liveCourseUpdateById(reqBody.payDbId, {
    paymentId: capture.id,
    paymentStatus: "paid",
  });

  const pass = reqBody.password || helper.genratePass(6);
  await studentRepo.createStudent({
    firstName: onlineData.name,
    email: onlineData.email,
    phoneNumber: onlineData.phone,
    isActive: true,
    password: pass,
    paymentCourseId: constants.COURSE.ONLINE_LIVE_CLASSES,
    course: onlineData.courses,
    source: `onlineSadhana_${onlineData._id}_${onlineData.month}`,
  });

  const { name, email, phone, price, currency, courses } = onlineData;
  const courseList = (courses || []).map((c) => ({ id: c.id }));

  for (let i = 0; i < courseList.length; i++) {
    const mentors = await courseRepo.getCourseBySlug("online-yoga-classes");
    const item = mentors.teachersData.find((obj) => courseList[i].id == obj.id);
    await helper.onlineSadhanaClassSendMail(name, email, item, pass);
  }

  const replacements = {
    name: name,
    phoneNo: phone,
    email: email,
    price: price,
    payId: capture.id,
    currency: currency,
    status: "paid",
    items: courseList,
  };
  await helper.adminOnlineSadhanaClassSendMail(replacements);

  const clientData = req ? extractClientData(req) : {};
  await paymentTrackingService.trackLiveClassPurchase(
    {
      paymentId: capture.id,
      ...clientData,
    },
    {
      email,
      phone,
      name,
      price,
      currency,
    },
  );

  return {
    status: 200,
    data: {
      status: "success",
      paymtId: capture.id,
      amount: Number(capture.amount?.value || onlineData.price || 0),
      currency: capture.amount?.currency_code || onlineData.currency,
    },
  };
}

function getPaypalPaymentResultLiveClasses(reqBody, req = null) {
  return new Promise(async (resolve, reject) => {
    try {
      const payDbId = reqBody.payDbId;
      const paypalOrderId = reqBody.paypalOrderId;
      const paymentDetails = await paymentRepo.getOneFromLiveCourse(payDbId);
      if (!paymentDetails) {
        return resolve({
          status: 404,
          data: { status: "failed", message: "Payment record not found" },
        });
      }
      if (paymentDetails.paymentStatus === "paid") {
        return resolve({
          status: 200,
          data: {
            status: "success",
            paymtId: paymentDetails.paymentId,
            amount: Number(paymentDetails.price || 0),
            currency: paymentDetails.currency,
          },
        });
      }
      if (paymentDetails.paymentId !== paypalOrderId) {
        return resolve({
          status: 400,
          data: { status: "failed", message: "PayPal order mismatch" },
        });
      }

      const order = await getPayPalOrder(paypalOrderId);
      if (order.status === "COMPLETED") {
        const returnData = await completePayPalLiveClassesPayment(
          order,
          reqBody,
          req,
        );
        return resolve(returnData);
      }
      if (order.status !== "APPROVED") {
        return resolve({
          status: 200,
          data: { status: "failed", paypalOrderId },
        });
      }

      const capturedOrder = await capturePayPalOrder(paypalOrderId, payDbId);
      const returnData = await completePayPalLiveClassesPayment(
        capturedOrder,
        reqBody,
        req,
      );
      return resolve(returnData);
    } catch (error) {
      return reject(error);
    }
  });
}

function updateOnlineSadhanaPaymentStatusForcefully(recordsToRecheck = null) {
  return new Promise(async (resolve, reject) => {
    try {
      const mentors = await courseRepo.getCourseBySlug("online-yoga-classes");
      const now = new Date();
      const fiveMinutesAhead = new Date(now.getTime() - 1 * 60 * 1000);
      const tenMinutesAhead = new Date(now.getTime() - 60 * 60 * 1000);
      // recordsToRecheck: records handed in by the payment reconcile cron;
      // otherwise the usual time-window query.
      const paymentData = Array.isArray(recordsToRecheck)
        ? recordsToRecheck
        : await paymentRepo.updateOnlineSadhanaPaymentStatusForcefully(
            tenMinutesAhead.toISOString(),
            fiveMinutesAhead.toISOString(),
          );
      for (const obj of paymentData) {
        // One failing record must not stop the rest of this run.
        try {
          if (obj.paymentType == "stripe") {
            const session = await stripe.checkout.sessions.retrieve(
              obj.paymentId,
            );
            if (session.payment_status == "paid") {
              const pass = helper.genratePass(6);
              await studentRepo.createStudent({
                firstName: obj.name,
                email: obj.email,
                phoneNumber: obj.phone,
                isActive: true,
                password: pass,
                paymentCourseId: constants.COURSE.ONLINE_LIVE_CLASSES,
                course: obj.courses,
                source: `onlineSadhana_${obj._id}_${obj.month}`,
              });
              await paymentRepo.liveCourseUpdateById(obj._id, {
                paymentStatus: "paid",
                isPaymentCheck: true,
              });
              // Track Live Class purchase (Stripe - forced status check)
              try {
                await paymentTrackingService.trackLiveClassPurchase(
                  {
                    paymentId: session.payment_intent,
                    clientIp: "",
                    userAgent: "",
                  },
                  {
                    email: obj.email,
                    phone: obj.phone,
                    name: obj.name,
                    price: obj.price,
                    currency: obj.currency,
                  },
                );
              } catch (e) {
                console.error(
                  "Live Class purchase tracking (Stripe force) failed:",
                  e?.message || e,
                );
              }
              for (let coursObj of obj.courses) {
                var item = mentors.teachersData.find(
                  (obj) => coursObj.id == obj.id,
                );
                if (item) {
                  await helper.onlineSadhanaClassSendMail(
                    obj.name,
                    obj.email,
                    item,
                    pass,
                  );
                }
              }
            } else {
              await paymentRepo.liveCourseUpdateById(obj._id, {
                isPaymentCheck: true,
              });
              await helper.completeOnlineSadhanaEmail(obj);
            }
          } else if (obj.paymentType == "paypal") {
            await processPayPalCronPayment(obj, {
              logLabel: "updateOnlineSadhanaPaymentStatusForcefully",
              getById: (id) => paymentRepo.getOneFromLiveCourse(id),
              markChecked: (id) =>
                paymentRepo.liveCourseUpdateById(id, { isPaymentCheck: true }),
              captureOrder: (orderId, payDbId) =>
                capturePayPalOrder(orderId, payDbId),
              completePayment: (order, record) =>
                completePayPalLiveClassesPayment(
                  order,
                  {
                    payDbId: record._id,
                    paypalOrderId: record.paymentId,
                    password: helper.genratePass(6),
                  },
                  null,
                ),
              sendReminder: (record) => helper.completeOnlineSadhanaEmail(record),
            });
          } else {
            const payments = await razorpay.orders.fetchPayments(obj.paymentId);
            if (payments.items && payments.items.length > 0) {
              const payment =
                payments.items.find((p) => p.status === "captured") ||
                payments.items[0];
              if (payment.status === "captured") {
                const generatedSignature = crypto
                  .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
                  .update(obj.paymentId + "|" + payment.id)
                  .digest("hex");
                if (
                  generatedSignature === payment.signature ||
                  !payment.signature
                ) {
                  const pass = helper.genratePass(6);
                  await studentRepo.createStudent({
                    firstName: obj.name,
                    email: obj.email,
                    phoneNumber: obj.phone,
                    isActive: true,
                    password: pass,
                    paymentCourseId: constants.COURSE.ONLINE_LIVE_CLASSES,
                    course: obj.courses,
                    source: `onlineSadhana_${obj._id}_${obj.month}`,
                  });
                  await paymentRepo.liveCourseUpdateById(obj._id, {
                    paymentStatus: "paid",
                    isPaymentCheck: true,
                  });
                  // Track Live Class purchase (Razorpay - forced status check)
                  try {
                    await paymentTrackingService.trackLiveClassPurchase(
                      {
                        paymentId: payment.id,
                        clientIp: "",
                        userAgent: "",
                      },
                      {
                        email: obj.email,
                        phone: obj.phone,
                        name: obj.name,
                        price: obj.price,
                        currency: obj.currency,
                      },
                    );
                  } catch (e) {
                    console.error(
                      "Live Class purchase tracking (Razorpay force) failed:",
                      e?.message || e,
                    );
                  }
                  for (let coursObj of obj.courses) {
                    var item = mentors.teachersData.find(
                      (obj) => coursObj.id == obj.id,
                    );
                    if (item) {
                      if (item) {
                        await helper.onlineSadhanaClassSendMail(
                          obj.name,
                          obj.email,
                          item,
                          pass,
                        );
                      }
                    }
                  }
                }
              }
            } else {
              await paymentRepo.liveCourseUpdateById(obj._id, {
                isPaymentCheck: true,
              });
              await helper.completeOnlineSadhanaEmail(obj);
            }
          }
        } catch (err) {
          console.error(
            `[cron] updateOnlineSadhanaPaymentStatusForcefully failed for record ${obj?._id}:`,
            err?.message || err,
          );
        }
      }
      resolve(1);
    } catch (error) {
      return reject(error);
    }
  });
}
function checkoutRazorpayNewPranaarabha(reqBody) {
  return new Promise(async (resolve, reject) => {
    try {
      const {
        courseId,
        studentId,
        paymentStatus,
        paymentBy,
        price,
        currency,
        email,
      } = reqBody;
      const paymentData = {
        courseId,
        studentId,
        paymentStatus,
        paymentBy,
      };
      const pay = await paymentRepo.createPaymentDetails(paymentData);
      const options = {
        amount: price * 100,
        currency: currency || "INR",
        receipt: "pranaarabha_" + Date.now(),
        payment_capture: 1,
      };
      const order = await razorpay.orders.create(options);
      await paymentRepo.updatePranaArambhPaymentUserData(pay._id, {
        paymentId: order.id,
      });
      resolve({
        success: true,
        orderId: order.id,
        razorpayKeyId: process.env.RAZORPAY_KEY_ID,
        payDbId: pay._id,
        amount: order.amount,
        currency: order.currency,
      });
    } catch (error) {
      return reject(error);
    }
  });
}
function checkoutStripe(reqBody) {
  return new Promise(async (resolve, reject) => {
    try {
      let paymentData = {
        courseId: reqBody.courseId,
        studentId: reqBody.studentId,
        paymentStatus: reqBody.paymentStatus,
        paymentBy: reqBody.paymentBy,
      };
      const pay = await paymentRepo.createPaymentDetails(paymentData);
      const session = await stripe.checkout.sessions.create({
        payment_method_types: ["card"],
        line_items: [
          {
            price: reqBody.priceId,
            quantity: 1,
          },
        ],
        mode: "payment",
        success_url: process.env.STRIP_URL,
        cancel_url: process.env.STRIP_URL,
        customer_email: reqBody.custEmail,
      });
      await paymentRepo.updatePranaArambhPaymentUserData(pay._id, {
        paymentId: session.id,
      });
      resolve({
        sessionId: session.id,
        payDbId: pay._id,
        url: session.url,
      });
    } catch (error) {
      return reject(error);
    }
  });
}
function updatePranaArambhPaymentStatusForcefully(recordsToRecheck = null) {
  return new Promise(async (resolve, reject) => {
    try {
      const now = new Date();
      const fiveMinutesAhead = new Date(now.getTime() - 1 * 60 * 1000);
      const tenMinutesAhead = new Date(now.getTime() - 40 * 60 * 1000);
      let course = constants.COURSE.PRANA_ARAMBHA;
      // recordsToRecheck: records handed in by the payment reconcile cron;
      // otherwise the usual time-window query.
      const paymentData = Array.isArray(recordsToRecheck)
        ? recordsToRecheck
        : await paymentRepo.updatePranaArambhPaymentStatusForcefully(
            tenMinutesAhead.toISOString(),
            fiveMinutesAhead.toISOString(),
          );
      for (const obj of paymentData) {
        // One failing record must not stop the rest of this run.
        try {
          let coursetitle = await courseRepo.getCourseById(course);
          let studentData = await studentRepo.getStudentById(obj.studentId);
          if (obj.paymentBy == "Stripe") {
            const session = await stripe.checkout.sessions.retrieve(
              obj.paymentId,
            );
            if (session.payment_status == "paid") {
              await paymentRepo.updatePranaArambhPaymentUserData(obj._id, {
                paymentStatus: "paid",
                isPaymentCheck: true,
              });
              if (
                studentData.paymentCourseId ==
                constants.COURSE.FOUNDATION_SPIRITUALITY
              ) {
                await helper.completeFoundationOfSpiritualityMail({
                  firstName: studentData.firstName,
                  email: studentData.email,
                  password: studentData.password,
                });
                course = studentData.paymentCourseId;
              } else {
                let date = new Date();
                let replacement = {
                  name: studentData.firstName,
                  course: coursetitle,
                  email: studentData.email,
                  date: date.toString(),
                  password: studentData.password,
                };
                await helper.sendPranaArambhEmail(replacement);
              }
              let updatedCourses = studentData.course.includes(course)
                ? studentData.course
                : [...studentData.course, course];
              await studentRepo.updateStudentCourse(
                obj.studentId,
                updatedCourses,
              );
            } else {
              await paymentRepo.updatePranaArambhPaymentUserData(obj._id, {
                isPaymentCheck: true,
              });
              if (
                studentData.paymentCourseId ==
                constants.COURSE.FOUNDATION_SPIRITUALITY
              ) {
                await helper.completefOSEmail(studentData);
              } else {
                await helper.completePranaArambhEmail(studentData);
              }
              // let updatedCourses = studentData.course.includes(course)
              //   ? studentData.course
              //   : [...studentData.course, course];
              // await studentRepo.updateStudentCourse(
              //   obj.studentId,
              //   updatedCourses
              // );
            }
          } else if (obj.paymentBy == "Paypal") {
            await processPayPalCronPayment(obj, {
              logLabel: "updatePranaArambhPaymentStatusForcefully",
              getById: (id) => paymentRepo.getPranaArambhPaymentDetailsById(id),
              markChecked: (id) =>
                paymentRepo.updatePranaArambhPaymentUserData(id, {
                  isPaymentCheck: true,
                }),
              captureOrder: (orderId, payDbId) =>
                captureOrderByRequestId(
                  orderId,
                  `prana-arambha-capture-${payDbId}-${orderId}`,
                ),
              completePayment: (order, record) =>
                completePayPalPranaArambhaPayment(
                  order,
                  {
                    payDbId: record._id,
                    paypalOrderId: record.paymentId,
                  },
                  null,
                ),
              sendReminder: async () => {
                if (!studentData) {
                  return;
                }
                if (
                  studentData.paymentCourseId ==
                  constants.COURSE.FOUNDATION_SPIRITUALITY
                ) {
                  await helper.completefOSEmail(studentData);
                } else {
                  await helper.completePranaArambhEmail(studentData);
                }
              },
            });
          } else {
            const payments = await razorpay.orders.fetchPayments(obj.paymentId);
            if (payments.items && payments.items.length > 0) {
              const payment =
                payments.items.find((p) => p.status === "captured") ||
                payments.items[0];
              if (payment.status === "captured") {
                const generatedSignature = crypto
                  .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
                  .update(obj.paymentId + "|" + payment.id)
                  .digest("hex");
                if (
                  generatedSignature === payment.signature ||
                  !payment.signature
                ) {
                  await paymentRepo.updatePranaArambhPaymentUserData(obj._id, {
                    paymentStatus: "paid",
                    isPaymentCheck: true,
                  });
                  if (
                    studentData.paymentCourseId ==
                    constants.COURSE.FOUNDATION_SPIRITUALITY
                  ) {
                    await helper.completeFoundationOfSpiritualityMail({
                      firstName: studentData.firstName,
                      email: studentData.email,
                      password: studentData.password,
                    });
                    course = studentData.paymentCourseId;
                  } else {
                    let date = new Date();
                    let replacement = {
                      name: studentData.firstName,
                      course: coursetitle,
                      email: studentData.email,
                      date: date.toString(),
                      password: studentData.password,
                    };
                    await helper.sendPranaArambhEmail(replacement);
                  }
                  let updatedCourses = studentData.course.includes(course)
                    ? studentData.course
                    : [...studentData.course, course];
                  await studentRepo.updateStudentCourse(
                    obj.studentId,
                    updatedCourses,
                  );
                }
              }
            } else {
              await paymentRepo.updatePranaArambhPaymentUserData(obj._id, {
                isPaymentCheck: true,
              });
              if (
                studentData.paymentCourseId ==
                constants.COURSE.FOUNDATION_SPIRITUALITY
              ) {
                await helper.completefOSEmail(studentData);
              } else {
                await helper.completePranaArambhEmail(studentData);
              }
              // let updatedCourses = studentData.course.includes(course)
              //   ? studentData.course
              //   : [...studentData.course, course];
              // await studentRepo.updateStudentCourse(
              //   obj.studentId,
              //   updatedCourses
              // );
            }
          }
        } catch (err) {
          console.error(
            `[cron] updatePranaArambhPaymentStatusForcefully failed for record ${obj?._id}:`,
            err?.message || err,
          );
        }
      }
      resolve(1);
    } catch (error) {
      return reject(error);
    }
  });
}
function updateabc() {
  return new Promise(async (resolve, reject) => {
    try {
      const id = constants.COURSE.BREATCH_DTOX;
      const d = await studentRepo.abc(id);
      for (let obj of d) {
        if (obj.course.length == 1 && obj.course[0] == id) {
          // await studentRepo.updateStudent({
          //   _id: obj._id,
          //   paymentCourseId: id,
          // });
          console.log("mdntasssk", obj.course);
        }
      }
      resolve(1);
    } catch (error) {
      return reject(error);
    }
  });
}
function createPranicPurificationStudent(user, password) {
  return new Promise(async (resolve, reject) => {
    try {
      let studentData = {
        email: user.email,
        firstName: user.name,
        isActive: true,
        password: password,
        phoneNumber: user.phoneNumber,
        course: [constants.COURSE.PRANIC_PURIFICATION],
        source: constants.STUDENT_SOURCCE.PRANIC + user._id,
        paymentCourseId: constants.COURSE.PRANIC_PURIFICATION,
      };
      let responseStudent = await studentRepo.createStudent(studentData);
      return resolve(responseStudent);
    } catch (error) {
      return reject(error);
    }
  });
}
function createPranicPurificationIIStudent(user, password) {
  return new Promise(async (resolve, reject) => {
    try {
      let studentData = {
        email: user.email,
        firstName: user.name,
        isActive: true,
        password: password,
        phoneNumber: user.phoneNumber,
        course: [constants.COURSE.PRANIC_PURIFICATION_II],
        source: `${constants.STUDENT_SOURCCE.PRANIC_II}${user._id}_${user.month}`,
        paymentCourseId: constants.COURSE.PRANIC_PURIFICATION_II,
      };
      let responseStudent = await studentRepo.createStudent(studentData);
      return resolve(responseStudent);
    } catch (error) {
      return reject(error);
    }
  });
}
async function captureOrderByRequestId(orderId, requestId) {
  return callPayPal(
    "post",
    `/v2/checkout/orders/${orderId}/capture`,
    {},
    requestId,
  );
}

async function finalizePayPalCronOrder(order, obj, options) {
  const capture = getPayPalCapture(order);
  if (capture && capture.status === "PENDING") {
    return;
  }
  const latestPayment = await options.getById(obj._id);
  if (!latestPayment) {
    return;
  }
  if (latestPayment.paymentStatus !== "paid") {
    await options.completePayment(order, obj);
  }
  await options.markChecked(obj._id);
}

async function processPayPalCronPayment(obj, options) {
  try {
    if (!obj.paymentId) {
      await options.markChecked(obj._id);
      if (options.sendReminder) {
        await options.sendReminder(obj);
      }
      return;
    }

    const latestPayment = await options.getById(obj._id);
    if (!latestPayment || latestPayment.paymentStatus === "paid") {
      return;
    }

    const order = await getPayPalOrder(obj.paymentId);
    if (order.status === "APPROVED") {
      const capturedOrder = await options.captureOrder(obj.paymentId, obj._id);
      await finalizePayPalCronOrder(capturedOrder, obj, options);
    } else if (order.status === "COMPLETED") {
      await finalizePayPalCronOrder(order, obj, options);
    } else {
      await options.markChecked(obj._id);
      if (options.sendReminder) {
        await options.sendReminder(obj);
      }
    }
  } catch (err) {
    console.error(`Error in ${options.logLabel} PayPal:`, err);
  }
}

//#region PayPal reconciliation cron
// The per-course *StatusForcefully crons look at a PayPal order only once, a few
// minutes after checkout, then set isPaymentCheck=true and never look again. If
// the student approved later, the capture came back PENDING, or the browser
// never returned to /confirmation, the order stayed "pending" in our DB even
// though PayPal took the money. This pass re-checks unpaid PayPal orders for
// every course until they settle, using each course's own result function so
// capture request ids, emails and course access match the normal flow.

function build200TTCPayPalReconcileBody(record) {
  // Same rule the checkout page uses: a remaining balance means 1st installment.
  const dueAmount = Number(record.dueAmount) || 0;
  return {
    password: helper.genratePass(6),
    installment: dueAmount > 0 ? "1st" : "2nd",
    dueAmnt: dueAmount,
  };
}

const PAYPAL_RECONCILE_HANDLERS = {
  twoHundredTTC: {
    getResult: (body) => getPaypalPaymentResult200TTC(body, null),
    extraBody: build200TTCPayPalReconcileBody,
  },
  liveClasses: {
    getResult: (body) => getPaypalPaymentResultLiveClasses(body, null),
    extraBody: () => ({ password: helper.genratePass(6) }),
  },
  swaraSadhana: {
    getResult: (body) => getPaypalPaymentResultSwaraSadhana(body, null),
    extraBody: () => ({ isPaymentCheck: true }),
  },
  pranaArambha: {
    getResult: (body) => getPaypalPaymentResultPranaArambha(body, null),
  },
  pranicPurification: {
    getResult: (body) => getPaypalPaymentResultPranicPurification(body, null),
    extraBody: () => ({ password: helper.genratePass(6) }),
  },
  pranicPurificationII: {
    getResult: (body) => getPaypalPaymentResultPranicPurificationII(body, null),
    extraBody: () => ({ password: helper.genratePass(6) }),
  },
  pranayamaCertification: {
    getResult: (body) =>
      getPaypalPaymentResultPranayamaCertification(body, null),
    extraBody: () => ({ password: helper.genratePass(6) }),
  },
  rishikesh: {
    getResult: (body) => getPaypalPaymentResultRishikesh(body, null),
  },
  bali: {
    getResult: (body) => getPaypalPaymentResultBali(body, null),
  },
  mysoreTTC: {
    getResult: (body) => getPaypalPaymentResultMysoreTTC(body, null),
  },
  retreat: {
    getResult: (body) => getPaypalPaymentResultRetreat(body, null),
  },
  personalGuidance: {
    getResult: (body) => getPaypalPaymentResultPg(body, null),
  },
};

function readPositiveNumberEnv(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

let isPayPalReconcileRunning = false;

/**
 * Re-checks unpaid PayPal orders for all courses and completes the ones PayPal
 * reports as paid.
 *
 * - COMPLETED order (money already taken): always recorded as paid.
 * - APPROVED order (student approved, not yet captured): captured only while
 *   the order is young (PAYPAL_RECONCILE_CAPTURE_MAX_HOURS) and only if the
 *   student has not already paid for the course on a newer order, so a retry
 *   never turns into a double charge.
 * - Anything else (CREATED, VOIDED, expired/404): left alone, retried next run.
 *
 * Records younger than PAYPAL_RECONCILE_MIN_AGE_MINUTES are skipped so this
 * never races the checkout page or the per-course crons on a fresh order.
 */
async function reconcilePendingPayPalPayments(options = {}) {
  if (isPayPalReconcileRunning) {
    return { skipped: true, reason: "already running" };
  }
  isPayPalReconcileRunning = true;

  const dryRun = !!options.dryRun;
  const lookbackDays =
    options.lookbackDays ??
    readPositiveNumberEnv("PAYPAL_RECONCILE_LOOKBACK_DAYS", 90);
  const minAgeMinutes =
    options.minAgeMinutes ??
    readPositiveNumberEnv("PAYPAL_RECONCILE_MIN_AGE_MINUTES", 75);
  const captureMaxHours =
    options.captureMaxHours ??
    readPositiveNumberEnv("PAYPAL_RECONCILE_CAPTURE_MAX_HOURS", 3);

  const now = Date.now();
  const startDate = new Date(now - lookbackDays * 24 * 60 * 60 * 1000);
  const endDate = new Date(now - minAgeMinutes * 60 * 1000);
  const summary = {
    checked: 0,
    completed: [],
    captured: [],
    skippedNewerPaid: [],
    stillPending: 0,
    errors: [],
  };

  try {
    for (const sourceKey of paymentRepo.getPayPalReconcileSourceKeys()) {
      const handler = PAYPAL_RECONCILE_HANDLERS[sourceKey];
      if (!handler) {
        continue;
      }

      let records = [];
      try {
        records = await paymentRepo.getUnpaidPayPalPayments(
          sourceKey,
          startDate,
          endDate,
        );
      } catch (err) {
        summary.errors.push({ sourceKey, error: err.message });
        continue;
      }

      for (const record of records) {
        summary.checked += 1;
        const label = `${sourceKey}:${record._id}:${record.paymentId}`;
        try {
          const order = await getPayPalOrder(record.paymentId);

          if (order.status === "APPROVED") {
            const ageHours =
              (now - new Date(record.created).getTime()) / (60 * 60 * 1000);
            if (ageHours > captureMaxHours) {
              summary.stillPending += 1;
              continue;
            }
            if (await paymentRepo.hasNewerPaidPayment(sourceKey, record)) {
              summary.skippedNewerPaid.push(label);
              continue;
            }
          } else if (order.status !== "COMPLETED") {
            summary.stillPending += 1;
            continue;
          }

          if (dryRun) {
            (order.status === "APPROVED"
              ? summary.captured
              : summary.completed
            ).push(`${label} (dry run)`);
            continue;
          }

          const result = await handler.getResult({
            payDbId: record._id,
            paypalOrderId: record.paymentId,
            ...(handler.extraBody ? handler.extraBody(record) : {}),
          });
          if (result?.data?.status === "success") {
            (order.status === "APPROVED"
              ? summary.captured
              : summary.completed
            ).push(label);
          } else {
            summary.stillPending += 1;
          }
        } catch (err) {
          // 404 = PayPal no longer has the order (never approved and expired).
          if (err.response?.status === 404) {
            summary.stillPending += 1;
            continue;
          }
          // e.g. capture status PENDING ("PayPal payment was not completed"):
          // leave it unpaid and try again on the next run.
          summary.errors.push({
            record: label,
            error: err.response?.data?.message || err.message,
          });
        }
      }
    }
  } finally {
    isPayPalReconcileRunning = false;
  }

  if (
    summary.completed.length ||
    summary.captured.length ||
    summary.skippedNewerPaid.length ||
    summary.errors.length
  ) {
    console.log(
      `[PayPal reconcile${dryRun ? " DRY RUN" : ""}]`,
      JSON.stringify(summary),
    );
  }
  return summary;
}
//#endregion

//#region Stripe / Razorpay reconciliation cron
// Same problem as PayPal: each course cron checks a Stripe/Razorpay payment
// once, shortly after checkout, then never again. This pass finds "pending"
// records that Stripe/Razorpay report as paid and hands each one to the
// course's own cron function, so the existing paid branch (status update,
// student account, emails, tracking) runs unchanged. Records the gateway does
// not report as paid are never handed over, so no reminder emails are sent.

// course key -> that course's existing cron function (accepts records).
const GATEWAY_RECONCILE_CRONS = {
  twoHundredTTC: (records) => updatePaymentStatusForcefully(records),
  liveClasses: (records) => updateOnlineSadhanaPaymentStatusForcefully(records),
  swaraSadhana: (records) => updateSwaraSadhanaPaymentStatusForcefully(records),
  pranaArambha: (records) => updatePranaArambhPaymentStatusForcefully(records),
  pranicPurification: (records) =>
    updatePranicPurificationStatusForcefully(records),
  pranicPurificationII: (records) =>
    updatePranicPurificationIIStatusForcefully(records),
  pranayamaCertification: (records) =>
    updatePranayamaCertificationStatusForcefully(records),
  rishikesh: (records) => updateRishikeshStatusForcefully(records),
  bali: (records) => updateBaliStatusForcefully(records),
  mysoreTTC: (records) => updateMysoreStatusForcefully(records),
  retreat: (records) => updateRetreatStatusForcefully(records),
  personalGuidance: (records) => updatePgStatusForcefully(records),
};

// Live keys can only read live sessions (cs_live_), test keys test ones.
function getStripeSessionPrefix() {
  return String(process.env.STRIP_KEY || "").includes("_live_")
    ? "cs_live_"
    : "cs_test_";
}

// Same "paid" rule the course crons use for Stripe.
async function isStripeSessionPaid(sessionId) {
  const session = await stripe.checkout.sessions.retrieve(sessionId);
  return session.payment_status == "paid";
}

// Same "paid" rule the course crons use for Razorpay: a captured payment.
async function isRazorpayOrderCaptured(orderId) {
  const payments = await razorpay.orders.fetchPayments(orderId);
  return (payments.items || []).some((p) => p.status === "captured");
}

let isGatewayReconcileRunning = false;

/**
 * Re-checks pending Stripe and Razorpay payments for all courses and completes
 * the ones the gateway reports as paid, through the course's own cron logic.
 * Nothing is captured or charged here: Stripe "paid" and Razorpay "captured"
 * mean the money has already been taken.
 *
 * Records younger than PAYMENT_RECONCILE_MIN_AGE_MINUTES (default 75) are left
 * to the checkout page and the per-course crons (whose windows end at <= 60).
 */
async function reconcilePendingStripeRazorpayPayments(options = {}) {
  if (isGatewayReconcileRunning) {
    return { skipped: true, reason: "already running" };
  }
  isGatewayReconcileRunning = true;

  const dryRun = !!options.dryRun;
  const lookbackDays =
    options.lookbackDays ??
    readPositiveNumberEnv("PAYMENT_RECONCILE_LOOKBACK_DAYS", 90);
  const minAgeMinutes =
    options.minAgeMinutes ??
    readPositiveNumberEnv("PAYMENT_RECONCILE_MIN_AGE_MINUTES", 75);

  const now = Date.now();
  const startDate = new Date(now - lookbackDays * 24 * 60 * 60 * 1000);
  const endDate = new Date(now - minAgeMinutes * 60 * 1000);
  const gateways = [
    { name: "stripe", idPrefix: getStripeSessionPrefix(), isPaid: isStripeSessionPaid },
    { name: "razorpay", idPrefix: "order_", isPaid: isRazorpayOrderCaptured },
  ];
  const summary = {
    checked: 0,
    completed: [],
    paidButNotCompleted: [],
    stillPending: 0,
    errors: [],
  };

  try {
    for (const sourceKey of paymentRepo.getPayPalReconcileSourceKeys()) {
      const runCourseCron = GATEWAY_RECONCILE_CRONS[sourceKey];
      if (!runCourseCron) {
        continue;
      }

      for (const gateway of gateways) {
        let records = [];
        try {
          records = await paymentRepo.getPendingGatewayPayments(
            sourceKey,
            gateway.name,
            gateway.idPrefix,
            startDate,
            endDate,
          );
        } catch (err) {
          summary.errors.push({ sourceKey, gateway: gateway.name, error: err.message });
          continue;
        }

        for (const record of records) {
          summary.checked += 1;
          const label = `${sourceKey}:${gateway.name}:${record._id}:${record.paymentId}`;
          try {
            if (!(await gateway.isPaid(record.paymentId))) {
              summary.stillPending += 1;
              continue;
            }
            if (dryRun) {
              summary.completed.push(`${label} (dry run)`);
              continue;
            }

            // The course cron logs its own per-record errors, so confirm the
            // outcome from the database rather than trusting the return value.
            await runCourseCron([record]);
            const status = await paymentRepo.getReconcilePaymentStatus(
              sourceKey,
              record._id,
            );
            (status === "paid"
              ? summary.completed
              : summary.paidButNotCompleted
            ).push(label);
          } catch (err) {
            summary.errors.push({
              record: label,
              error: err?.error?.description || err?.message || String(err),
            });
          }
        }
      }
    }
  } finally {
    isGatewayReconcileRunning = false;
  }

  if (
    summary.completed.length ||
    summary.paidButNotCompleted.length ||
    summary.errors.length
  ) {
    console.log(
      `[Stripe/Razorpay reconcile${dryRun ? " DRY RUN" : ""}]`,
      JSON.stringify(summary),
    );
  }
  return summary;
}
//#endregion

function updatePranicPurificationStatusForcefully(recordsToRecheck = null) {
  return new Promise(async (resolve, reject) => {
    try {
      const now = new Date();
      const fiveMinutesAhead = new Date(now.getTime() - 1 * 60 * 1000);
      const tenMinutesAhead = new Date(now.getTime() - 10 * 60 * 1000);
      // recordsToRecheck: records handed in by the payment reconcile cron;
      // otherwise the usual time-window query.
      const paymentData = Array.isArray(recordsToRecheck)
        ? recordsToRecheck
        : await paymentRepo.updatePranicPurificationStatusForcefully(
            tenMinutesAhead.toISOString(),
            fiveMinutesAhead.toISOString(),
          );
      for (const obj of paymentData) {
        // One failing record must not stop the rest of this run.
        try {
          const password = helper.genratePass(6);
          if (obj.paymentType == "stripe") {
            const session = await stripe.checkout.sessions.retrieve(
              obj.paymentId,
            );
            if (session.payment_status == "paid") {
              await paymentRepo.pranicPurificationUpdateById(obj._id, {
                paymentStatus: "paid",
                isPaymentCheck: true,
              });
              createPranicPurificationStudent(obj, password);
              helper.completePranicPurificationAutomationEmail(obj, password);
              paymentTrackingService.trackPranicPurificationPurchase(
                {
                  paymentId: session.payment_intent,
                  clientIp: "",
                  userAgent: "",
                  fbc: "",
                  fbp: "",
                },
                {
                  email: obj.email,
                  phoneNumber: obj.phoneNumber,
                  name: obj.name,
                  price: obj.price,
                  currency: obj.currency,
                },
              );
            } else {
              await paymentRepo.pranicPurificationUpdateById(obj._id, {
                isPaymentCheck: true,
              });
              await helper.completePranicPurificationEmail(obj);
            }
          } else if (obj.paymentType == "paypal") {
            await processPayPalCronPayment(obj, {
              logLabel: "updatePranicPurificationStatusForcefully",
              getById: (id) =>
                paymentRepo.getPranicPurificationPaymentDetailsById(id),
              markChecked: (id) =>
                paymentRepo.pranicPurificationUpdateById(id, {
                  isPaymentCheck: true,
                }),
              captureOrder: (orderId, payDbId) =>
                captureOrderByRequestId(
                  orderId,
                  `pranic-capture-${payDbId}-${orderId}`,
                ),
              completePayment: (order, record) =>
                completePayPalPranicPurificationPayment(
                  order,
                  {
                    payDbId: record._id,
                    paypalOrderId: record.paymentId,
                    password,
                  },
                  null,
                ),
              sendReminder: (record) =>
                helper.completePranicPurificationEmail(record),
            });
          } else {
            const payments = await razorpay.orders.fetchPayments(obj.paymentId);
            if (payments.items && payments.items.length > 0) {
              const payment =
                payments.items.find((p) => p.status === "captured") ||
                payments.items[0];
              if (payment.status === "captured") {
                const generatedSignature = crypto
                  .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
                  .update(obj.paymentId + "|" + payment.id)
                  .digest("hex");
                if (
                  generatedSignature === payment.signature ||
                  !payment.signature
                ) {
                  await paymentRepo.pranicPurificationUpdateById(obj._id, {
                    paymentStatus: "paid",
                    isPaymentCheck: true,
                  });
                  createPranicPurificationStudent(obj, password);
                  helper.completePranicPurificationAutomationEmail(obj, password);
                  paymentTrackingService.trackPranicPurificationPurchase(
                    {
                      paymentId: obj.paymentId,
                      clientIp: "",
                      userAgent: "",
                      fbc: "",
                      fbp: "",
                    },
                    {
                      email: obj.email,
                      phoneNumber: obj.phoneNumber,
                      name: obj.name,
                      price: obj.price,
                      currency: obj.currency,
                    },
                  );
                }
              }
            } else {
              await paymentRepo.pranicPurificationUpdateById(obj._id, {
                isPaymentCheck: true,
              });
              await helper.completePranicPurificationEmail(obj);
            }
          }
        } catch (err) {
          console.error(
            `[cron] updatePranicPurificationStatusForcefully failed for record ${obj?._id}:`,
            err?.message || err,
          );
        }
      }
      resolve(1);
    } catch (error) {
      return reject(error);
    }
  });
}
function updatePranicPurificationIIStatusForcefully(recordsToRecheck = null) {
  return new Promise(async (resolve, reject) => {
    try {
      const now = new Date();
      const fiveMinutesAhead = new Date(now.getTime() - 1 * 60 * 1000);
      const tenMinutesAhead = new Date(now.getTime() - 30 * 60 * 1000);
      // recordsToRecheck: records handed in by the payment reconcile cron;
      // otherwise the usual time-window query.
      const paymentData = Array.isArray(recordsToRecheck)
        ? recordsToRecheck
        : await paymentRepo.updatePranicPurificationIIStatusForcefully(
            tenMinutesAhead.toISOString(),
            fiveMinutesAhead.toISOString(),
          );
      for (const obj of paymentData) {
        // One failing record must not stop the rest of this run.
        try {
          const password = helper.genratePass(6);
          if (obj.paymentType == "stripe") {
            const session = await stripe.checkout.sessions.retrieve(
              obj.paymentId,
            );
            if (session.payment_status == "paid") {
              await paymentRepo.pranicPurificationIIUpdateById(obj._id, {
                paymentStatus: "paid",
                isPaymentCheck: true,
              });
              createPranicPurificationIIStudent(obj, password);
              helper.completePranicPurificationIIAutomationEmail(obj, password);
              paymentTrackingService.trackPranicPurificationIIPurchase(
                {
                  paymentId: session.payment_intent,
                  clientIp: "",
                  userAgent: "",
                  fbc: "",
                  fbp: "",
                },
                {
                  email: obj.email,
                  phoneNumber: obj.phoneNumber,
                  name: obj.name,
                  price: obj.price,
                  currency: obj.currency,
                },
              );
            } else {
              await paymentRepo.pranicPurificationIIUpdateById(obj._id, {
                isPaymentCheck: true,
              });
              await helper.completePranicPurificationIIEmail(obj);
            }
          } else if (obj.paymentType == "paypal") {
            await processPayPalCronPayment(obj, {
              logLabel: "updatePranicPurificationIIStatusForcefully",
              getById: (id) =>
                paymentRepo.getPranicPurificationIIPaymentDetailsById(id),
              markChecked: (id) =>
                paymentRepo.pranicPurificationIIUpdateById(id, {
                  isPaymentCheck: true,
                }),
              captureOrder: (orderId, payDbId) =>
                captureOrderByRequestId(
                  orderId,
                  `pranic-II-capture-${payDbId}-${orderId}`,
                ),
              completePayment: (order, record) =>
                completePayPalPranicPurificationIIPayment(
                  order,
                  {
                    payDbId: record._id,
                    paypalOrderId: record.paymentId,
                    password,
                  },
                  null,
                ),
              sendReminder: (record) =>
                helper.completePranicPurificationIIEmail(record),
            });
          } else {
            const payments = await razorpay.orders.fetchPayments(obj.paymentId);
            if (payments.items && payments.items.length > 0) {
              const payment = payments.items.find((p) => p.status == "captured");
              if (payment && payment.status === "captured") {
                const generatedSignature = crypto
                  .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
                  .update(obj.paymentId + "|" + payment.id)
                  .digest("hex");
                if (
                  generatedSignature === payment.signature ||
                  !payment.signature
                ) {
                  await paymentRepo.pranicPurificationIIUpdateById(obj._id, {
                    paymentStatus: "paid",
                    isPaymentCheck: true,
                  });
                  createPranicPurificationIIStudent(obj, password);
                  helper.completePranicPurificationIIAutomationEmail(
                    obj,
                    password,
                  );
                  paymentTrackingService.trackPranicPurificationIIPurchase(
                    {
                      paymentId: obj.paymentId,
                      clientIp: "",
                      userAgent: "",
                      fbc: "",
                      fbp: "",
                    },
                    {
                      email: obj.email,
                      phoneNumber: obj.phoneNumber,
                      name: obj.name,
                      price: obj.price,
                      currency: obj.currency,
                    },
                  );
                }
              }
            } else {
              await paymentRepo.pranicPurificationIIUpdateById(obj._id, {
                isPaymentCheck: true,
              });
              await helper.completePranicPurificationIIEmail(obj);
            }
          }
        } catch (err) {
          console.error(
            `[cron] updatePranicPurificationIIStatusForcefully failed for record ${obj?._id}:`,
            err?.message || err,
          );
        }
      }
      resolve(1);
    } catch (error) {
      return reject(error);
    }
  });
}
function updateRishikeshStatusForcefully(recordsToRecheck = null) {
  return new Promise(async (resolve, reject) => {
    try {
      const now = new Date();
      const fiveMinutesAhead = new Date(now.getTime() - 1 * 60 * 1000);
      const tenMinutesAhead = new Date(now.getTime() - 50 * 60 * 1000);
      // recordsToRecheck: records handed in by the payment reconcile cron;
      // otherwise the usual time-window query.
      const paymentData = Array.isArray(recordsToRecheck)
        ? recordsToRecheck
        : await paymentRepo.updateRishikeshStatusForcefully(
            tenMinutesAhead.toISOString(),
            fiveMinutesAhead.toISOString(),
          );
      for (const obj of paymentData) {
        // One failing record must not stop the rest of this run.
        try {
          if (obj.paymentType == "stripe") {
            const session = await stripe.checkout.sessions.retrieve(
              obj.paymentId,
            );
            if (session.payment_status == "paid") {
              await paymentRepo.rishikeshUpdateById(obj._id, {
                paymentStatus: "paid",
                isPaymentCheck: true,
              });
              helper.sendRishikeshCourseEmail(obj);
              paymentTrackingService.trackRishikeshPurchase(
                {
                  paymentId: session.payment_intent,
                  clientIp: "",
                  userAgent: "",
                  fbc: "",
                  fbp: "",
                },
                {
                  email: obj.email,
                  phoneNumber: obj.phoneNumber,
                  name: obj.name,
                  price: obj.price,
                  currency: obj.currency,
                },
              );
            } else {
              await paymentRepo.rishikeshUpdateById(obj._id, {
                isPaymentCheck: true,
              });
              await helper.completeRishikeshEmail(obj);
            }
          } else if (obj.paymentType == "paypal") {
            try {
              if (!obj.paymentId) {
                await paymentRepo.rishikeshUpdateById(obj._id, {
                  isPaymentCheck: true,
                });
                await helper.completeRishikeshEmail(obj);
              } else {
                const reqBody = {
                  payDbId: obj._id,
                  paypalOrderId: obj.paymentId,
                };
                const order = await getPayPalOrder(obj.paymentId);
                if (order.status === "APPROVED") {
                  const capturedOrder = await capturePayPalOrder(
                    obj.paymentId,
                    obj._id,
                  );
                  await completePayPalRishikeshPayment(
                    capturedOrder,
                    reqBody,
                    null,
                  );
                  await paymentRepo.rishikeshUpdateById(obj._id, {
                    isPaymentCheck: true,
                  });
                } else if (order.status === "COMPLETED") {
                  await completePayPalRishikeshPayment(order, reqBody, null);
                  await paymentRepo.rishikeshUpdateById(obj._id, {
                    isPaymentCheck: true,
                  });
                } else {
                  await paymentRepo.rishikeshUpdateById(obj._id, {
                    isPaymentCheck: true,
                  });
                  await helper.completeRishikeshEmail(obj);
                }
              }
            } catch (err) {
              console.error(
                "Error in updateRishikeshStatusForcefully PayPal:",
                err,
              );
            }
          } else {
            const payments = await razorpay.orders.fetchPayments(obj.paymentId);
            if (payments.items && payments.items.length > 0) {
              const payment =
                payments.items.find((p) => p.status === "captured") ||
                payments.items[0];
              if (payment.status === "captured") {
                const generatedSignature = crypto
                  .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
                  .update(obj.paymentId + "|" + payment.id)
                  .digest("hex");
                if (
                  generatedSignature === payment.signature ||
                  !payment.signature
                ) {
                  await paymentRepo.rishikeshUpdateById(obj._id, {
                    paymentStatus: "paid",
                    isPaymentCheck: true,
                  });
                  helper.sendRishikeshCourseEmail(obj);
                  paymentTrackingService.trackRishikeshPurchase(
                    {
                      paymentId: obj.paymentId,
                      clientIp: "",
                      userAgent: "",
                      fbc: "",
                      fbp: "",
                    },
                    {
                      email: obj.email,
                      phoneNumber: obj.phoneNumber,
                      name: obj.name,
                      price: obj.price,
                      currency: obj.currency,
                    },
                  );
                }
              }
            } else {
              await paymentRepo.rishikeshUpdateById(obj._id, {
                isPaymentCheck: true,
              });
              await helper.completeRishikeshEmail(obj);
            }
          }
        } catch (err) {
          console.error(
            `[cron] updateRishikeshStatusForcefully failed for record ${obj?._id}:`,
            err?.message || err,
          );
        }
      }
      resolve(1);
    } catch (error) {
      return reject(error);
    }
  });
}
function updateMysoreStatusForcefully(recordsToRecheck = null) {
  return new Promise(async (resolve, reject) => {
    try {
      const now = new Date();
      const fiveMinutesAhead = new Date(now.getTime() - 1 * 60 * 1000);
      const tenMinutesAhead = new Date(now.getTime() - 50 * 60 * 1000);
      // recordsToRecheck: records handed in by the payment reconcile cron;
      // otherwise the usual time-window query.
      const paymentData = Array.isArray(recordsToRecheck)
        ? recordsToRecheck
        : await paymentRepo.updateMysoreStatusForcefully(
            tenMinutesAhead.toISOString(),
            fiveMinutesAhead.toISOString(),
          );
      for (const obj of paymentData) {
        // One failing record must not stop the rest of this run.
        try {
          if (obj.paymentType == "stripe") {
            const session = await stripe.checkout.sessions.retrieve(
              obj.paymentId,
            );
            if (session.payment_status == "paid") {
              await paymentRepo.mysoreTTCUpdateById(obj._id, {
                paymentStatus: "paid",
                isPaymentCheck: true,
              });
              helper.sendMysoreTTCCourseEmail(obj);
              if (paymentTrackingService.trackMysoreTTCPurchase) {
                paymentTrackingService.trackMysoreTTCPurchase(
                  {
                    paymentId: session.payment_intent,
                    clientIp: "",
                    userAgent: "",
                    fbc: "",
                    fbp: "",
                  },
                  {
                    email: obj.email,
                    phoneNumber: obj.phoneNumber,
                    name: obj.name,
                    price: obj.price,
                    currency: obj.currency,
                  },
                );
              }
            } else {
              await paymentRepo.mysoreTTCUpdateById(obj._id, {
                isPaymentCheck: true,
              });
              await helper.completeMysoreTTCEmail(obj);
            }
          } else if (obj.paymentType == "paypal") {
            try {
              if (!obj.paymentId) {
                await paymentRepo.mysoreTTCUpdateById(obj._id, {
                  isPaymentCheck: true,
                });
                await helper.completeMysoreTTCEmail(obj);
              } else {
                const reqBody = {
                  payDbId: obj._id,
                  paypalOrderId: obj.paymentId,
                };
                const order = await getPayPalOrder(obj.paymentId);
                if (order.status === "APPROVED") {
                  const capturedOrder = await capturePayPalOrder(
                    obj.paymentId,
                    obj._id,
                  );
                  await completePayPalMysoreTTCPayment(
                    capturedOrder,
                    reqBody,
                    null,
                  );
                  await paymentRepo.mysoreTTCUpdateById(obj._id, {
                    isPaymentCheck: true,
                  });
                } else if (order.status === "COMPLETED") {
                  await completePayPalMysoreTTCPayment(order, reqBody, null);
                  await paymentRepo.mysoreTTCUpdateById(obj._id, {
                    isPaymentCheck: true,
                  });
                } else {
                  await paymentRepo.mysoreTTCUpdateById(obj._id, {
                    isPaymentCheck: true,
                  });
                  await helper.completeMysoreTTCEmail(obj);
                }
              }
            } catch (err) {
              console.error(
                "Error in updateMysoreStatusForcefully PayPal:",
                err,
              );
            }
          } else {
            const payments = await razorpay.orders.fetchPayments(obj.paymentId);
            if (payments.items && payments.items.length > 0) {
              const payment =
                payments.items.find((p) => p.status === "captured") ||
                payments.items[0];
              if (payment.status === "captured") {
                const generatedSignature = crypto
                  .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
                  .update(obj.paymentId + "|" + payment.id)
                  .digest("hex");
                if (
                  generatedSignature === payment.signature ||
                  !payment.signature
                ) {
                  await paymentRepo.mysoreTTCUpdateById(obj._id, {
                    paymentStatus: "paid",
                    isPaymentCheck: true,
                  });
                  helper.sendMysoreTTCCourseEmail(obj);
                  if (paymentTrackingService.trackMysoreTTCPurchase) {
                    paymentTrackingService.trackMysoreTTCPurchase(
                      {
                        paymentId: obj.paymentId,
                        clientIp: "",
                        userAgent: "",
                        fbc: "",
                        fbp: "",
                      },
                      {
                        email: obj.email,
                        phoneNumber: obj.phoneNumber,
                        name: obj.name,
                        price: obj.price,
                        currency: obj.currency,
                      },
                    );
                  }
                }
              }
            } else {
              await paymentRepo.mysoreTTCUpdateById(obj._id, {
                isPaymentCheck: true,
              });
              await helper.completeMysoreTTCEmail(obj);
            }
          }
        } catch (err) {
          console.error(
            `[cron] updateMysoreStatusForcefully failed for record ${obj?._id}:`,
            err?.message || err,
          );
        }
      }
      resolve(1);
    } catch (error) {
      return reject(error);
    }
  });
}

function checkoutStripeForBali(reqBody) {
  return new Promise(async (resolve, reject) => {
    try {
      reqBody.paymentType = "stripe";
      let pay = await paymentRepo.createBaliData(reqBody);
      const session = await stripe.checkout.sessions.create({
        payment_method_types: ["card"],
        line_items: [
          {
            price_data: {
              currency: reqBody.currency,
              unit_amount: parseInt(parseFloat(reqBody.price) * 100),
              product_data: {
                name: "Custom Payment",
              },
            },
            quantity: 1,
          },
        ],
        mode: "payment",
        success_url: process.env.STRIP_URL,
        cancel_url: process.env.STRIP_URL,
        customer_email: reqBody.email,
      });
      await paymentRepo.baliUpdateById(pay._id, {
        paymentId: session.id,
      });
      return resolve({
        sessionId: session.id,
        payDbId: pay._id,
        url: session.url,
      });
    } catch (error) {
      return reject(error);
    }
  });
}
function getStripePaymentResultBali(reqBody) {
  return new Promise(async (resolve, reject) => {
    try {
      const session = await stripe.checkout.sessions.retrieve(
        reqBody.sessionId,
      );
      if (session.payment_status == "paid") {
        const user = await paymentRepo.updateBaliStudentData(
          reqBody.payDbId,
          session.payment_intent,
          true,
        );
        await helper.sendBaliCourseEmail(user);
        return resolve({
          status: 200,
          data: {
            status: "success",
            paymtId: session.payment_intent,
            amount: session.amount_total / 100,
            currency: session.currency,
          },
        });
      } else {
        await paymentRepo.updateBaliStudentData(reqBody.payDbId, null, false);
        return resolve({
          status: 200,
          data: {
            status: "failed",
            sessionId: reqBody.sessionId,
          },
        });
      }
    } catch (error) {
      return reject(error);
    }
  });
}

// ─── Bali PayPal ──────────────────────────────────────────────────────

function checkoutPaypalForBali(reqBody) {
  return new Promise(async (resolve, reject) => {
    try {
      const currency = PAYPAL_CURRENCY;
      const amount = formatPayPalAmount(reqBody.price);
      reqBody.paymentType = "paypal";
      reqBody.currency = currency;
      reqBody.price = amount;

      let pay = await paymentRepo.createBaliData(reqBody);

      const hourLabel = reqBody.hour ? `${reqBody.hour} Hours` : "Bali";
      const courseDescription = `${hourLabel} Yoga Teacher Training in Bali Payment`;
      const cancelSlug =
        reqBody.hour === 100
          ? "/checkout/100-hour-yoga-teacher-training-in-bali"
          : reqBody.hour === 300
            ? "/checkout/300-hour-yoga-teacher-training-in-bali"
            : "/checkout/200-hour-yoga-teacher-training-in-bali";

      const order = await callPayPal(
        "post",
        "/v2/checkout/orders",
        {
          intent: "CAPTURE",
          purchase_units: [
            {
              reference_id: `Bali_${pay._id}`,
              custom_id: String(pay._id),
              description: courseDescription,
              amount: {
                currency_code: currency,
                value: amount,
              },
            },
          ],
          application_context: {
            brand_name: "Yoga Vidya School",
            shipping_preference: "NO_SHIPPING",
            user_action: "PAY_NOW",
            return_url: getPayPalRedirectUrl("/confirmation"),
            cancel_url: getPayPalRedirectUrl(cancelSlug),
          },
        },
        `Bali-create-${pay._id}`,
      );

      const approvalUrl = getPayPalApproveUrl(order);
      if (!order.id || !approvalUrl) {
        throw new Error("PayPal approval URL was not returned");
      }

      await paymentRepo.baliUpdateById(pay._id, { paymentId: order.id });
      return resolve({
        orderId: order.id,
        payDbId: pay._id,
        approvalUrl,
      });
    } catch (error) {
      return reject(error);
    }
  });
}

async function completePayPalBaliPayment(order, reqBody, req) {
  const capture = getPayPalCapture(order);
  if (!capture || capture.status !== "COMPLETED") {
    throw new Error("PayPal payment was not completed");
  }

  const user = await paymentRepo.updateBaliStudentData(
    reqBody.payDbId,
    capture.id,
    true,
  );
  await helper.sendBaliCourseEmail(user);
  const clientData = req ? extractClientData(req) : {};
  paymentTrackingService.trackBaliPurchase
    ? paymentTrackingService.trackBaliPurchase(
        { paymentId: capture.id, ...clientData },
        user,
      )
    : null;

  return {
    status: 200,
    data: {
      status: "success",
      paymtId: capture.id,
      amount: Number(capture.amount?.value || user.price || 0),
      currency: capture.amount?.currency_code || user.currency,
    },
  };
}

function getPaypalPaymentResultBali(reqBody, req = null) {
  return new Promise(async (resolve, reject) => {
    try {
      const payDbId = reqBody.payDbId;
      const paypalOrderId = reqBody.paypalOrderId;
      const paymentDetails =
        await paymentRepo.getBaliPaymentDetailsById(payDbId);
      if (!paymentDetails) {
        return resolve({
          status: 404,
          data: { status: "failed", message: "Payment record not found" },
        });
      }
      if (paymentDetails.paymentStatus === "paid") {
        return resolve({
          status: 200,
          data: {
            status: "success",
            paymtId: paymentDetails.paymentId,
            amount: Number(paymentDetails.price || 0),
            currency: paymentDetails.currency,
          },
        });
      }
      if (paymentDetails.paymentId !== paypalOrderId) {
        return resolve({
          status: 400,
          data: { status: "failed", message: "PayPal order mismatch" },
        });
      }

      const order = await getPayPalOrder(paypalOrderId);
      if (order.status === "COMPLETED") {
        const returnData = await completePayPalBaliPayment(order, reqBody, req);
        return resolve(returnData);
      }
      if (order.status !== "APPROVED") {
        return resolve({
          status: 200,
          data: { status: "failed", paypalOrderId },
        });
      }

      const capturedOrder = await capturePayPalOrder(paypalOrderId, payDbId);
      const returnData = await completePayPalBaliPayment(
        capturedOrder,
        reqBody,
        req,
      );
      return resolve(returnData);
    } catch (error) {
      return reject(error);
    }
  });
}

function updateBaliStatusForcefully(recordsToRecheck = null) {
  return new Promise(async (resolve, reject) => {
    try {
      const now = new Date();
      const fiveMinutesAhead = new Date(now.getTime() - 1 * 60 * 1000);
      const tenMinutesAhead = new Date(now.getTime() - 50 * 60 * 1000);
      // recordsToRecheck: records handed in by the payment reconcile cron;
      // otherwise the usual time-window query.
      const paymentData = Array.isArray(recordsToRecheck)
        ? recordsToRecheck
        : await paymentRepo.updateBaliStatusForcefully(
            tenMinutesAhead.toISOString(),
            fiveMinutesAhead.toISOString(),
          );
      for (const obj of paymentData) {
        // One failing record must not stop the rest of this run.
        try {
          if (obj.paymentType == "stripe") {
            const session = await stripe.checkout.sessions.retrieve(
              obj.paymentId,
            );
            if (session.payment_status == "paid") {
              await paymentRepo.baliUpdateById(obj._id, {
                paymentStatus: "paid",
                isPaymentCheck: true,
              });
              helper.sendBaliCourseEmail(obj);
            } else {
              await paymentRepo.baliUpdateById(obj._id, {
                isPaymentCheck: true,
              });
              await helper.completeBaliEmail(obj);
            }
          } else if (obj.paymentType == "paypal") {
            try {
              if (!obj.paymentId) {
                await paymentRepo.baliUpdateById(obj._id, {
                  isPaymentCheck: true,
                });
                await helper.completeBaliEmail(obj);
              } else {
                const reqBody = {
                  payDbId: obj._id,
                  paypalOrderId: obj.paymentId,
                };
                const order = await getPayPalOrder(obj.paymentId);
                if (order.status === "APPROVED") {
                  const capturedOrder = await capturePayPalOrder(
                    obj.paymentId,
                    obj._id,
                  );
                  await completePayPalBaliPayment(
                    capturedOrder,
                    reqBody,
                    null,
                  );
                  await paymentRepo.baliUpdateById(obj._id, {
                    isPaymentCheck: true,
                  });
                } else if (order.status === "COMPLETED") {
                  await completePayPalBaliPayment(order, reqBody, null);
                  await paymentRepo.baliUpdateById(obj._id, {
                    isPaymentCheck: true,
                  });
                } else {
                  await paymentRepo.baliUpdateById(obj._id, {
                    isPaymentCheck: true,
                  });
                  await helper.completeBaliEmail(obj);
                }
              }
            } catch (err) {
              console.error("Error in updateBaliStatusForcefully PayPal:", err);
            }
          }
        } catch (err) {
          console.error(
            `[cron] updateBaliStatusForcefully failed for record ${obj?._id}:`,
            err?.message || err,
          );
        }
      }
      resolve(1);
    } catch (error) {
      return reject(error);
    }
  });
}
function verifyRazorpayPaymentOnlineSadhana({
  razorpay_order_id,
  razorpay_payment_id,
  razorpay_signature,
  payDbId,
  clientIpReq,
  userAgentReq,
  reqBody,
}) {
  return new Promise(async (resolve, reject) => {
    try {
      const hmac = crypto.createHmac("sha256", process.env.RAZORPAY_KEY_SECRET);
      hmac.update(razorpay_order_id + "|" + razorpay_payment_id);
      const generatedSignature = hmac.digest("hex");
      if (generatedSignature !== razorpay_signature) {
        return resolve({ status: "failed", reason: "Signature mismatch" });
      }
      const val = {
        paymentStatus: "paid",
        payDbId: payDbId,
        paymentId: razorpay_payment_id,
      };
      const onlineData = await paymentRepo.liveCourseUpdateById(val.payDbId, {
        paymentId: val.paymentId,
        paymentStatus: val.paymentStatus,
      });
      await studentRepo.createStudent({
        firstName: onlineData.name,
        email: onlineData.email,
        phoneNumber: onlineData.phone,
        isActive: true,
        password: reqBody.password,
        paymentCourseId: constants.COURSE.ONLINE_LIVE_CLASSES,
        course: onlineData.courses,
        source: `onlineSadhana_${onlineData._id}_${onlineData.month}`,
      });
      const customer = await paymentRepo.getOneFromLiveCourse(val.payDbId);
      const {
        name,
        email,
        phone,
        currency,
        price,
        courses,
        paymentStatus,
        paymentId,
      } = customer;
      const courseList = courses.map((course) => ({
        id: course.id,
      }));
      const clientIp = clientIpReq;
      const userAgent = userAgentReq;
      for (var i = 0; i < courseList.length; i++) {
        const mentors = await courseRepo.getCourseBySlug("online-yoga-classes");
        var item = mentors.teachersData.find(
          (obj) => courseList[i].id == obj.id,
        );
        await helper.onlineSadhanaClassSendMail(
          name,
          email,
          item,
          reqBody.password,
        );
      }
      const replacements = {
        name: name,
        phoneNo: phone,
        email: email,
        price: price,
        payId: paymentId,
        currency: currency,
        status: paymentStatus,
        items: courseList,
      };
      await helper.adminOnlineSadhanaClassSendMail(replacements);
      await paymentTrackingService.trackLiveClassPurchase(
        {
          paymentId: val.paymentId,
          clientIp,
          userAgent,
          fbc: reqBody?.fbc || "",
          fbp: reqBody?.fbq || "",
        },
        {
          email,
          phone,
          name,
          price,
          currency,
        },
      );
      return resolve({ status: "success", paymentId, amount: price, currency });
    } catch (error) {
      return reject(error);
    }
  });
}
function verifyStripePaymentOnlineSadhana(reqBody, clientIpReq, userAgentReq) {
  return new Promise(async (resolve, reject) => {
    try {
      const session = await stripe.checkout.sessions.retrieve(
        reqBody.sessionId,
      );
      if (session.payment_status == "paid") {
        let val = {
          paymentStatus: "paid",
          payDbId: reqBody.dbPay,
          paymentId: session.payment_intent,
        };
        const onlineData = await paymentRepo.liveCourseUpdateById(val.payDbId, {
          paymentId: val.paymentId,
          paymentStatus: val.paymentStatus,
        });
        await studentRepo.createStudent({
          firstName: onlineData.name,
          email: onlineData.email,
          phoneNumber: onlineData.phone,
          isActive: true,
          password: reqBody.password,
          paymentCourseId: constants.COURSE.ONLINE_LIVE_CLASSES,
          course: onlineData.courses,
          source: `onlineSadhana_${onlineData._id}_${onlineData.month}`,
        });
        var { name, email, phone, price, currency, courses } = onlineData;
        const courseList = courses.reduce((acc, course) => {
          acc.push({
            id: course.id,
          });
          return acc;
        }, []);
        for (var i = 0; i < courseList.length; i++) {
          const mentors = await courseRepo.getCourseBySlug(
            "online-yoga-classes",
          );
          var item = mentors.teachersData.find(
            (obj) => courseList[i].id == obj.id,
          );
          await helper.onlineSadhanaClassSendMail(
            name,
            email,
            item,
            reqBody.password,
          );
        }
        const replacements = {
          name: name,
          phoneNo: phone,
          email: email,
          price: price,
          payId: val.paymentId,
          currency: currency,
          status: val.paymentStatus,
          items: courseList,
        };
        await helper.adminOnlineSadhanaClassSendMail(replacements);
        await paymentTrackingService.trackLiveClassPurchase(
          {
            paymentId: val.paymentId || session.payment_intent,
            clientIp: clientIpReq,
            userAgent: userAgentReq,
            fbc: reqBody?.fbc || "",
            fbp: reqBody?.fbq || "",
          },
          {
            email,
            phone,
            name,
            price,
            currency,
          },
        );
        return resolve({
          status: "success",
          sessionId: reqBody.sessionId,
          paymtId: session.payment_intent,
          amount: session.amount_total / 100,
          currency: session.currency,
        });
      }
    } catch (error) {
      return reject(error);
    }
  });
}
function checkoutRazorpayForPranayamaCertification(reqBody) {
  return new Promise(async (resolve, reject) => {
    try {
      let pay;
      if (reqBody.id) {
        let data =
          await paymentRepo.getPranayamaCertificationPaymentDetailsById(
            reqBody.id,
          );
        await paymentRepo.updatePranayamaCertificationPayment(
          { price: +data.price + reqBody.price, dueAmount: 0 },
          reqBody.id,
        );
        pay = await paymentRepo.getPranayamaCertificationPaymentDetailsById(
          reqBody.id,
        );
      } else {
        let userData = {
          name: reqBody.name,
          email: reqBody.email,
          phoneNumber: reqBody.phoneNumber,
          currency: reqBody.currency,
          price: reqBody.price,
          paymentType: "razorpay",
          dueAmount: reqBody.dueAmount || 0,
          month: reqBody.month || "February, 2027",
        };
        pay = await paymentRepo.createPranayamaCertificationData(userData);
      }
      const amountInSubunits = reqBody.price * 100;
      const options = {
        amount: amountInSubunits,
        currency: reqBody.currency,
        receipt: `PranCert_${pay._id}`,
        payment_capture: 1,
      };
      const order = await razorpay.orders.create(options);
      await paymentRepo.updatePranayamaCertificationPayment(
        { paymentId: order.id },
        pay._id,
      );
      return resolve({
        orderId: order.id,
        razorpayKey: process.env.RAZORPAY_KEY_ID,
        payDbId: pay._id,
        amount: amountInSubunits,
      });
    } catch (error) {
      return reject(error);
    }
  });
}
function getRazorPaymentResultPranayamaCertification(reqBody, req = null) {
  return new Promise(async (resolve, reject) => {
    try {
      const hmac = crypto.createHmac("sha256", razorpay.key_secret);
      hmac.update(reqBody.razorpayOrderId + "|" + reqBody.razorpayPaymentId);
      const generatedSignature = hmac.digest("hex");
      if (generatedSignature === reqBody.razorpaySignature) {
        const user = await paymentRepo.updatePranayamaCertificationData(
          reqBody.payDbId,
          reqBody.razorpayPaymentId,
          true,
        );
        await savePranaArambhOnPranayamaCertification(user, reqBody);
        await helper.sendPranayamaCertificationEmail(user, reqBody.password);
        return resolve({
          amount: +user.price,
          currency: user.currency,
        });
      } else {
        await paymentRepo.updatePranayamaCertificationData(
          reqBody.payDbId,
          null,
          false,
        );
        return reject("Payment verification failed");
      }
    } catch (error) {
      return reject(error);
    }
  });
}
function checkoutStripeForPranayamaCertification(reqBody) {
  return new Promise(async (resolve, reject) => {
    try {
      let pay;
      if (reqBody.id) {
        let data =
          await paymentRepo.getPranayamaCertificationPaymentDetailsById(
            reqBody.id,
          );
        await paymentRepo.updatePranayamaCertificationPayment(
          { price: +data.price + reqBody.price, dueAmount: 0 },
          reqBody.id,
        );
        pay = await paymentRepo.getPranayamaCertificationPaymentDetailsById(
          reqBody.id,
        );
      } else {
        let userData = {
          name: reqBody.name,
          email: reqBody.email,
          phoneNumber: reqBody.phoneNumber,
          currency: reqBody.currency,
          price: reqBody.price,
          paymentType: "stripe",
          dueAmount: reqBody.dueAmount || 0,
          month: reqBody.month || "February, 2027",
        };
        pay = await paymentRepo.createPranayamaCertificationData(userData);
      }
      const session = await stripe.checkout.sessions.create({
        payment_method_types: ["card"],
        line_items: [
          {
            price_data: {
              currency: reqBody.currency,
              unit_amount: reqBody.price * 100,
              product_data: {
                name: "Custom Payment",
              },
            },
            quantity: 1,
          },
        ],
        mode: "payment",
        success_url: process.env.STRIP_URL,
        cancel_url: process.env.STRIP_URL,
        customer_email: reqBody.email,
      });
      await paymentRepo.updatePranayamaCertificationPayment(
        { paymentId: session.id },
        pay._id,
      );
      return resolve({
        sessionId: session.id,
        payDbId: pay._id,
        url: session.url,
      });
    } catch (error) {
      return reject(error);
    }
  });
}
function getStripePaymentResultPranayamaCertification(reqBody, req = null) {
  return new Promise(async (resolve, reject) => {
    try {
      const session = await stripe.checkout.sessions.retrieve(
        reqBody.sessionId,
      );
      if (session.payment_status == "paid") {
        const user = await paymentRepo.updatePranayamaCertificationData(
          reqBody.payDbId,
          session.payment_intent,
          true,
        );
        await savePranaArambhOnPranayamaCertification(user, reqBody);
        await helper.sendPranayamaCertificationEmail(user, reqBody.password);
        return resolve({
          status: "success",
          sessionId: reqBody.sessionId,
          paymtId: session.payment_intent,
          amount: session.amount_total / 100,
          currency: session.currency,
        });
      } else {
        await paymentRepo.updatePranayamaCertificationData(
          reqBody.payDbId,
          null,
          false,
        );
        return resolve({
          status: "failed",
          sessionId: reqBody.sessionId,
        });
      }
    } catch (error) {
      return reject(error);
    }
  });
}
function savePranaArambhOnPranayamaCertification(user, reqBody) {
  return new Promise(async (resolve, reject) => {
    try {
      let studentData = {
        email: user.email,
        firstName: user.name,
        isActive: true,
        password: reqBody.password,
        course: [constants.COURSE.PRANAYAMA_CERTIFICATION],
        source: `PranayamaCertification_${user._id}_${user.month || "February, 2027"}`,
        paymentCourseId: constants.COURSE.PRANAYAMA_CERTIFICATION,
      };
      if (user.phoneNumber && user.phoneNumber !== "N/A") {
        studentData.phoneNumber = user.phoneNumber;
      }
      await studentRepo.createStudent(studentData);
      return resolve(1);
    } catch (error) {
      return reject(error);
    }
  });
}
function checkoutRazorpayRetreat(reqBody) {
  return new Promise(async (resolve, reject) => {
    try {
      reqBody.paymentType = "razorpay";
      let pay = await paymentRepo.createRetreatData(reqBody);
      const amountInSubunits = reqBody.price * 100;
      const isRishikesh =
        reqBody.slug === "rishikesh-retreat" ||
        reqBody.courseType === "rishikesh-retreat" ||
        (reqBody.month && reqBody.month.includes("2027")) ||
        (reqBody.retreatName && reqBody.retreatName.toLowerCase().includes("rishikesh"));
      const receiptPrefix = isRishikesh ? "retreat_rshk_" : "retreat_mysore_";
      const options = {
        amount: amountInSubunits,
        currency: reqBody.currency,
        receipt: `${receiptPrefix}${pay._id}`,
        payment_capture: 1,
      };
      const order = await razorpay.orders.create(options);
      await paymentRepo.retreatUpdateById(pay._id, {
        paymentId: order.id,
      });
      return resolve({
        orderId: order.id,
        razorpayKey: process.env.RAZORPAY_KEY_ID,
        payDbId: pay._id,
        amount: amountInSubunits,
      });
    } catch (error) {
      return reject(error);
    }
  });
}
function getRazorPaymentResultRetreat(reqBody, req = null) {
  return new Promise(async (resolve, reject) => {
    try {
      const hmac = crypto.createHmac("sha256", razorpay.key_secret);
      hmac.update(reqBody.razorpayOrderId + "|" + reqBody.razorpayPaymentId);
      const generatedSignature = hmac.digest("hex");
      if (generatedSignature === reqBody.razorpaySignature) {
        const user = await paymentRepo.updateRetreatePaymentStatusData(
          reqBody.payDbId,
          reqBody.razorpayPaymentId,
          true,
        );
        await helper.sendRetreatPaymentEmail(user);
        const clientData = req ? extractClientData(req) : {};
        paymentTrackingService.trackRetreatPurchase(
          {
            paymentId: reqBody.razorpayPaymentId,
            ...clientData,
          },
          user,
        );
        return resolve({
          amount: +user.price,
          currency: user.currency,
        });
      } else {
        await paymentRepo.updateRetreatePaymentStatusData(
          reqBody.payDbId,
          null,
          false,
        );
        return reject("Payment verification failed");
      }
    } catch (error) {
      return reject(error);
    }
  });
}
function checkoutStripeForRetreat(reqBody) {
  return new Promise(async (resolve, reject) => {
    try {
      reqBody.paymentType = "stripe";
      let pay = await paymentRepo.createRetreatData(reqBody);
      const session = await stripe.checkout.sessions.create({
        payment_method_types: ["card"],
        line_items: [
          {
            price_data: {
              currency: reqBody.currency,
              unit_amount: reqBody.price * 100,
              product_data: {
                name: "Custom Payment",
              },
            },
            quantity: 1,
          },
        ],
        mode: "payment",
        success_url: process.env.STRIP_URL,
        cancel_url: process.env.STRIP_URL,
        customer_email: reqBody.email,
      });
      await paymentRepo.retreatUpdateById(pay._id, {
        paymentId: session.id,
      });
      return resolve({
        sessionId: session.id,
        payDbId: pay._id,
        url: session.url,
      });
    } catch (error) {
      return reject(error);
    }
  });
}
function getStripePaymentResultRetreat(reqBody, req = null) {
  return new Promise(async (resolve, reject) => {
    try {
      const session = await stripe.checkout.sessions.retrieve(
        reqBody.sessionId,
      );
      if (session.payment_status == "paid") {
        const user = await paymentRepo.updateRetreatePaymentStatusData(
          reqBody.payDbId,
          session.payment_intent,
          true,
        );
        await helper.sendRetreatPaymentEmail(user);
        const clientData = req ? extractClientData(req) : {};
        paymentTrackingService.trackRetreatPurchase(
          {
            paymentId: session.payment_intent,
            ...clientData,
          },
          user,
        );
        return resolve({
          status: 200,
          data: {
            status: "success",
            paymtId: session.payment_intent,
            amount: session.amount_total / 100,
            currency: session.currency,
          },
        });
      } else {
        await paymentRepo.updateRetreatePaymentStatusData(
          reqBody.payDbId,
          null,
          false,
        );
        return resolve({
          status: 200,
          data: {
            status: "failed",
            sessionId: reqBody.sessionId,
          },
        });
      }
    } catch (error) {
      return reject(error);
    }
  });
}
function checkoutPaypalForRetreat(reqBody) {
  return new Promise(async (resolve, reject) => {
    try {
      const currency = PAYPAL_CURRENCY;
      const amount = formatPayPalAmount(reqBody.price);
      reqBody.paymentType = "paypal";
      reqBody.currency = currency;
      reqBody.price = amount;

      let pay = await paymentRepo.createRetreatData(reqBody);

      const isRishikesh =
        reqBody.slug === "rishikesh-retreat" ||
        reqBody.courseType === "rishikesh-retreat" ||
        (reqBody.month && reqBody.month.includes("2027")) ||
        (reqBody.retreatName && reqBody.retreatName.toLowerCase().includes("rishikesh"));
      const retreatDesc = isRishikesh
        ? "The Essence of Yoga – Rishikesh Retreat Payment"
        : "The Essence of Yoga – Mysore Retreat Payment";
      const cancelPath = isRishikesh
        ? "/checkout/rishikesh-retreat"
        : "/checkout/mysore-retreat";

      const order = await callPayPal(
        "post",
        "/v2/checkout/orders",
        {
          intent: "CAPTURE",
          purchase_units: [
            {
              reference_id: `Retreat_${pay._id}`,
              custom_id: String(pay._id),
              description: retreatDesc,
              amount: {
                currency_code: currency,
                value: amount,
              },
            },
          ],
          application_context: {
            brand_name: "Yoga Vidya School",
            shipping_preference: "NO_SHIPPING",
            user_action: "PAY_NOW",
            return_url: getPayPalRedirectUrl("/confirmation"),
            cancel_url: getPayPalRedirectUrl(cancelPath),
          },
        },
        `Retreat-create-${pay._id}`,
      );

      const approvalUrl = getPayPalApproveUrl(order);
      if (!order.id || !approvalUrl) {
        throw new Error("PayPal approval URL was not returned");
      }

      await paymentRepo.retreatUpdateById(pay._id, { paymentId: order.id });
      return resolve({
        orderId: order.id,
        payDbId: pay._id,
        approvalUrl,
      });
    } catch (error) {
      return reject(error);
    }
  });
}
async function completePayPalRetreatPayment(order, reqBody, req) {
  const capture = getPayPalCapture(order);
  if (!capture || capture.status !== "COMPLETED") {
    throw new Error("PayPal payment was not completed");
  }

  const user = await paymentRepo.updateRetreatePaymentStatusData(
    reqBody.payDbId,
    capture.id,
    true,
  );
  await helper.sendRetreatPaymentEmail(user);
  const clientData = req ? extractClientData(req) : {};
  paymentTrackingService.trackRetreatPurchase(
    {
      paymentId: capture.id,
      ...clientData,
    },
    user,
  );

  return {
    status: 200,
    data: {
      status: "success",
      paymtId: capture.id,
      amount: Number(capture.amount?.value || user.price || 0),
      currency: capture.amount?.currency_code || user.currency,
    },
  };
}
function getPaypalPaymentResultRetreat(reqBody, req = null) {
  return new Promise(async (resolve, reject) => {
    try {
      const payDbId = reqBody.payDbId;
      const paypalOrderId = reqBody.paypalOrderId;
      const paymentDetails =
        await paymentRepo.getRetreatPaymentDetailsById(payDbId);
      if (!paymentDetails) {
        return resolve({
          status: 404,
          data: { status: "failed", message: "Payment record not found" },
        });
      }
      if (paymentDetails.paymentStatus === "paid") {
        return resolve({
          status: 200,
          data: {
            status: "success",
            paymtId: paymentDetails.paymentId,
            amount: Number(paymentDetails.price || 0),
            currency: paymentDetails.currency,
          },
        });
      }
      if (paymentDetails.paymentId !== paypalOrderId) {
        return resolve({
          status: 400,
          data: { status: "failed", message: "PayPal order mismatch" },
        });
      }

      const order = await getPayPalOrder(paypalOrderId);
      if (order.status === "COMPLETED") {
        const returnData = await completePayPalRetreatPayment(
          order,
          reqBody,
          req,
        );
        return resolve(returnData);
      }
      if (order.status !== "APPROVED") {
        return resolve({
          status: 200,
          data: { status: "failed", paypalOrderId },
        });
      }

      const capturedOrder = await capturePayPalOrder(paypalOrderId, payDbId);
      const returnData = await completePayPalRetreatPayment(
        capturedOrder,
        reqBody,
        req,
      );
      return resolve(returnData);
    } catch (error) {
      return reject(error);
    }
  });
}
// ─── Rishikesh PayPal ──────────────────────────────────────────────────
function checkoutPaypalForRishikesh(reqBody) {
  return new Promise(async (resolve, reject) => {
    try {
      const currency = PAYPAL_CURRENCY;
      const amount = formatPayPalAmount(reqBody.price);
      reqBody.paymentType = "paypal";
      reqBody.currency = currency;
      reqBody.price = amount;

      let pay = await paymentRepo.createRishikeshData(reqBody);

      const hourLabel = reqBody.hour ? `${reqBody.hour} Hours` : "Rishikesh";
      const courseDescription = `${hourLabel} Yoga Teacher Training in Rishikesh Payment`;
      const cancelSlug =
        reqBody.hour === 100
          ? "/checkout/100-hours-yoga-teacher-training-in-rishikesh"
          : reqBody.hour === 300
            ? "/checkout/300-hours-yoga-teacher-training-in-rishikesh"
            : "/checkout/200-hours-yoga-teacher-training-in-rishikesh";

      const order = await callPayPal(
        "post",
        "/v2/checkout/orders",
        {
          intent: "CAPTURE",
          purchase_units: [
            {
              reference_id: `Rishikesh_${pay._id}`,
              custom_id: String(pay._id),
              description: courseDescription,
              amount: {
                currency_code: currency,
                value: amount,
              },
            },
          ],
          application_context: {
            brand_name: "Yoga Vidya School",
            shipping_preference: "NO_SHIPPING",
            user_action: "PAY_NOW",
            return_url: getPayPalRedirectUrl("/confirmation"),
            cancel_url: getPayPalRedirectUrl(cancelSlug),
          },
        },
        `Rishikesh-create-${pay._id}`,
      );

      const approvalUrl = getPayPalApproveUrl(order);
      if (!order.id || !approvalUrl) {
        throw new Error("PayPal approval URL was not returned");
      }

      await paymentRepo.rishikeshUpdateById(pay._id, { paymentId: order.id });
      return resolve({
        orderId: order.id,
        payDbId: pay._id,
        approvalUrl,
      });
    } catch (error) {
      return reject(error);
    }
  });
}
async function completePayPalRishikeshPayment(order, reqBody, req) {
  const capture = getPayPalCapture(order);
  if (!capture || capture.status !== "COMPLETED") {
    throw new Error("PayPal payment was not completed");
  }

  const user = await paymentRepo.updateRishikeshStudentData(
    reqBody.payDbId,
    capture.id,
    true,
  );
  await helper.sendRishikeshCourseEmail(user);
  const clientData = req ? extractClientData(req) : {};
  paymentTrackingService.trackRishikeshPurchase(
    {
      paymentId: capture.id,
      ...clientData,
    },
    user,
  );

  return {
    status: 200,
    data: {
      status: "success",
      paymtId: capture.id,
      amount: Number(capture.amount?.value || user.price || 0),
      currency: capture.amount?.currency_code || user.currency,
    },
  };
}
function getPaypalPaymentResultRishikesh(reqBody, req = null) {
  return new Promise(async (resolve, reject) => {
    try {
      const payDbId = reqBody.payDbId;
      const paypalOrderId = reqBody.paypalOrderId;
      const paymentDetails =
        await paymentRepo.getRishikeshPaymentDetailsById(payDbId);
      if (!paymentDetails) {
        return resolve({
          status: 404,
          data: { status: "failed", message: "Payment record not found" },
        });
      }
      if (paymentDetails.paymentStatus === "paid") {
        return resolve({
          status: 200,
          data: {
            status: "success",
            paymtId: paymentDetails.paymentId,
            amount: Number(paymentDetails.price || 0),
            currency: paymentDetails.currency,
          },
        });
      }
      if (paymentDetails.paymentId !== paypalOrderId) {
        return resolve({
          status: 400,
          data: { status: "failed", message: "PayPal order mismatch" },
        });
      }

      const order = await getPayPalOrder(paypalOrderId);
      if (order.status === "COMPLETED") {
        const returnData = await completePayPalRishikeshPayment(
          order,
          reqBody,
          req,
        );
        return resolve(returnData);
      }
      if (order.status !== "APPROVED") {
        return resolve({
          status: 200,
          data: { status: "failed", paypalOrderId },
        });
      }

      const capturedOrder = await capturePayPalOrder(paypalOrderId, payDbId);
      const returnData = await completePayPalRishikeshPayment(
        capturedOrder,
        reqBody,
        req,
      );
      return resolve(returnData);
    } catch (error) {
      return reject(error);
    }
  });
}
// ─── Mysore TTC PayPal ──────────────────────────────────────────────────
function checkoutPaypalForMysoreTTC(reqBody) {
  return new Promise(async (resolve, reject) => {
    try {
      const currency = PAYPAL_CURRENCY;
      const amount = formatPayPalAmount(reqBody.price);
      reqBody.paymentType = "paypal";
      reqBody.currency = currency;
      reqBody.price = amount;

      let pay = await paymentRepo.createMysoreTTCData(reqBody);

      const hourLabel = reqBody.hour ? `${reqBody.hour} Hours` : "Mysore";
      const courseDescription = `${hourLabel} Yoga Teacher Training in Mysore Payment`;
      const cancelSlug =
        reqBody.hour === 100
          ? "/checkout/100-hours-yoga-teacher-training-in-mysore"
          : "/checkout/200-hours-yoga-teacher-training-in-mysore";

      const order = await callPayPal(
        "post",
        "/v2/checkout/orders",
        {
          intent: "CAPTURE",
          purchase_units: [
            {
              reference_id: `Mysore_${pay._id}`,
              custom_id: String(pay._id),
              description: courseDescription,
              amount: {
                currency_code: currency,
                value: amount,
              },
            },
          ],
          application_context: {
            brand_name: "Yoga Vidya School",
            shipping_preference: "NO_SHIPPING",
            user_action: "PAY_NOW",
            return_url: getPayPalRedirectUrl("/confirmation"),
            cancel_url: getPayPalRedirectUrl(cancelSlug),
          },
        },
        `Mysore-create-${pay._id}`,
      );

      const approvalUrl = getPayPalApproveUrl(order);
      if (!order.id || !approvalUrl) {
        throw new Error("PayPal approval URL was not returned");
      }

      await paymentRepo.mysoreTTCUpdateById(pay._id, { paymentId: order.id });
      return resolve({
        orderId: order.id,
        payDbId: pay._id,
        approvalUrl,
      });
    } catch (error) {
      return reject(error);
    }
  });
}
async function completePayPalMysoreTTCPayment(order, reqBody, req) {
  const capture = getPayPalCapture(order);
  if (!capture || capture.status !== "COMPLETED") {
    throw new Error("PayPal payment was not completed");
  }
  const user = await paymentRepo.updateMysoreTTCStudentData(
    reqBody.payDbId,
    capture.id,
    true,
  );
  await helper.sendMysoreTTCCourseEmail(user);
  const clientData = req ? extractClientData(req) : {};
  if (paymentTrackingService.trackMysoreTTCPurchase) {
    paymentTrackingService.trackMysoreTTCPurchase(
      {
        paymentId: capture.id,
        ...clientData,
      },
      user,
    );
  }
  return {
    status: 200,
    data: {
      status: "success",
      paymtId: capture.id,
      amount: Number(capture.amount?.value || user.price || 0),
      currency: capture.amount?.currency_code || user.currency,
    },
  };
}
function getPaypalPaymentResultMysoreTTC(reqBody, req = null) {
  return new Promise(async (resolve, reject) => {
    try {
      const payDbId = reqBody.payDbId;
      const paypalOrderId = reqBody.paypalOrderId;
      const paymentDetails =
        await paymentRepo.getMysoreTTCPaymentDetailsById(payDbId);
      if (!paymentDetails) {
        return resolve({
          status: 404,
          data: { status: "failed", message: "Payment record not found" },
        });
      }
      if (paymentDetails.paymentStatus === "paid") {
        return resolve({
          status: 200,
          data: {
            status: "success",
            paymtId: paymentDetails.paymentId,
            amount: Number(paymentDetails.price || 0),
            currency: paymentDetails.currency,
          },
        });
      }
      if (paymentDetails.paymentId !== paypalOrderId) {
        return resolve({
          status: 400,
          data: { status: "failed", message: "PayPal order mismatch" },
        });
      }
      const order = await getPayPalOrder(paypalOrderId);
      if (order.status === "COMPLETED") {
        const returnData = await completePayPalMysoreTTCPayment(
          order,
          reqBody,
          req,
        );
        return resolve(returnData);
      }
      if (order.status !== "APPROVED") {
        return resolve({
          status: 200,
          data: { status: "failed", paypalOrderId },
        });
      }
      const capturedOrder = await capturePayPalOrder(paypalOrderId, payDbId);
      const returnData = await completePayPalMysoreTTCPayment(
        capturedOrder,
        reqBody,
        req,
      );
      return resolve(returnData);
    } catch (error) {
      return reject(error);
    }
  });
}
function updateRetreatStatusForcefully(recordsToRecheck = null) {
  return new Promise(async (resolve, reject) => {
    try {
      const now = new Date();
      const fiveMinutesAhead = new Date(now.getTime() - 1 * 60 * 1000);
      const tenMinutesAhead = new Date(now.getTime() - 10 * 60 * 1000);
      // recordsToRecheck: records handed in by the payment reconcile cron;
      // otherwise the usual time-window query.
      const paymentData = Array.isArray(recordsToRecheck)
        ? recordsToRecheck
        : await paymentRepo.updateRetreatStatusForcefully(
            tenMinutesAhead.toISOString(),
            fiveMinutesAhead.toISOString(),
          );
      for (const obj of paymentData) {
        // One failing record must not stop the rest of this run.
        try {
          if (obj.paymentType == "stripe") {
            const session = await stripe.checkout.sessions.retrieve(
              obj.paymentId,
            );
            if (session.payment_status == "paid") {
              await paymentRepo.retreatUpdateById(obj._id, {
                paymentStatus: "paid",
                isPaymentCheck: true,
              });
              helper.sendRetreatPaymentEmail(obj);
            } else {
              await paymentRepo.retreatUpdateById(obj._id, {
                isPaymentCheck: true,
              });
              await helper.completeRetreatPaymentEmail(obj);
            }
          } else if (obj.paymentType == "paypal") {
            await processPayPalCronPayment(obj, {
              logLabel: "updateRetreatStatusForcefully",
              getById: (id) => paymentRepo.getRetreatPaymentDetailsById(id),
              markChecked: (id) =>
                paymentRepo.retreatUpdateById(id, { isPaymentCheck: true }),
              captureOrder: (orderId, payDbId) =>
                capturePayPalOrder(orderId, payDbId),
              completePayment: (order, record) =>
                completePayPalRetreatPayment(
                  order,
                  {
                    payDbId: record._id,
                    paypalOrderId: record.paymentId,
                  },
                  null,
                ),
              sendReminder: (record) => helper.completeRetreatPaymentEmail(record),
            });
          } else {
            const payments = await razorpay.orders.fetchPayments(obj.paymentId);
            if (payments.items && payments.items.length > 0) {
              const payment = payments.items.find((p) => p.status == "captured");
              if (payment && payment.status === "captured") {
                const generatedSignature = crypto
                  .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
                  .update(obj.paymentId + "|" + payment.id)
                  .digest("hex");
                if (
                  generatedSignature === payment.signature ||
                  !payment.signature
                ) {
                  await paymentRepo.retreatUpdateById(obj._id, {
                    paymentStatus: "paid",
                    isPaymentCheck: true,
                  });
                  await helper.sendRetreatPaymentEmail(obj);
                }
              }
            } else {
              await paymentRepo.retreatUpdateById(obj._id, {
                isPaymentCheck: true,
              });
              await helper.completeRetreatPaymentEmail(obj);
            }
          }
        } catch (err) {
          console.error(
            `[cron] updateRetreatStatusForcefully failed for record ${obj?._id}:`,
            err?.message || err,
          );
        }
      }
      resolve(1);
    } catch (error) {
      return reject(error);
    }
  });
}
function checkoutRazorpayPg(reqBody) {
  return new Promise(async (resolve, reject) => {
    try {
      const selectedDate = new Date(reqBody.selectedDate);
      let todayDate = new Date();
      todayDate = new Date(
        todayDate.getFullYear(),
        todayDate.getMonth(),
        todayDate.getDate(),
      );
      if (selectedDate >= todayDate) {
        reqBody.paymentType = "razorpay";
        let pay = await paymentRepo.createPgData(reqBody);
        const amountInSubunits = reqBody.price * 100;
        const options = {
          amount: amountInSubunits,
          currency: reqBody.currency,
          receipt: `pg_${pay._id}`,
          payment_capture: 1,
        };
        const order = await razorpay.orders.create(options);
        await paymentRepo.pgUpdateById(pay._id, {
          paymentId: order.id,
        });
        return resolve({
          orderId: order.id,
          razorpayKey: process.env.RAZORPAY_KEY_ID,
          payDbId: pay._id,
          amount: amountInSubunits,
        });
      } else {
        return reject({
          message: "Date is not correct",
        });
      }
    } catch (error) {
      return reject(error);
    }
  });
}
function getRazorPaymentResultPg(reqBody, req = null) {
  return new Promise(async (resolve, reject) => {
    try {
      const hmac = crypto.createHmac("sha256", razorpay.key_secret);
      hmac.update(reqBody.razorpayOrderId + "|" + reqBody.razorpayPaymentId);
      const generatedSignature = hmac.digest("hex");
      if (generatedSignature === reqBody.razorpaySignature) {
        const user = await paymentRepo.updatePgPaymentStatusData(
          reqBody.payDbId,
          reqBody.razorpayPaymentId,
          true,
        );
        await helper.sendPgPaymentEmail(user);
        const clientData = req ? extractClientData(req) : {};
        paymentTrackingService.trackPgPurchase(
          {
            paymentId: reqBody.razorpayPaymentId,
            ...clientData,
          },
          user,
        );
        return resolve({
          amount: +user.price,
          currency: user.currency,
        });
      } else {
        await paymentRepo.updatePgPaymentStatusData(
          reqBody.payDbId,
          null,
          false,
        );
        return reject("Payment verification failed");
      }
    } catch (error) {
      return reject(error);
    }
  });
}
function checkoutStripeForPg(reqBody) {
  return new Promise(async (resolve, reject) => {
    try {
      reqBody.paymentType = "stripe";
      let pay = await paymentRepo.createPgData(reqBody);
      const session = await stripe.checkout.sessions.create({
        payment_method_types: ["card"],
        line_items: [
          {
            price_data: {
              currency: reqBody.currency,
              unit_amount: reqBody.price * 100,
              product_data: {
                name: "Custom Payment",
              },
            },
            quantity: 1,
          },
        ],
        mode: "payment",
        success_url: process.env.STRIP_URL,
        cancel_url: process.env.STRIP_URL,
        customer_email: reqBody.email,
      });
      await paymentRepo.pgUpdateById(pay._id, {
        paymentId: session.id,
      });
      return resolve({
        sessionId: session.id,
        payDbId: pay._id,
        url: session.url,
      });
    } catch (error) {
      return reject(error);
    }
  });
}
function getStripePaymentResultPg(reqBody, req = null) {
  return new Promise(async (resolve, reject) => {
    try {
      const session = await stripe.checkout.sessions.retrieve(
        reqBody.sessionId,
      );
      if (session.payment_status == "paid") {
        const user = await paymentRepo.updatePgPaymentStatusData(
          reqBody.payDbId,
          session.payment_intent,
          true,
        );
        await helper.sendPgPaymentEmail(user);
        const clientData = req ? extractClientData(req) : {};
        paymentTrackingService.trackPgPurchase(
          {
            paymentId: session.payment_intent,
            ...clientData,
          },
          user,
        );
        return resolve({
          status: 200,
          data: {
            status: "success",
            paymtId: session.payment_intent,
            amount: session.amount_total / 100,
            currency: session.currency,
          },
        });
      } else {
        await paymentRepo.updatePgPaymentStatusData(
          reqBody.payDbId,
          null,
          false,
        );
        return resolve({
          status: 200,
          data: {
            status: "failed",
            sessionId: reqBody.sessionId,
          },
        });
      }
    } catch (error) {
      return reject(error);
    }
  });
}
async function completePayPalPgPayment(order, reqBody, req) {
  const capture = getPayPalCapture(order);
  if (!capture || capture.status !== "COMPLETED") {
    throw new Error("PayPal payment was not completed");
  }

  const paymentDetails = await paymentRepo.getPgPaymentDetailsById(reqBody.payDbId);
  if (!paymentDetails) {
    throw new Error("Payment record not found");
  }

  const capturedCurrency = String(
    capture.amount?.currency_code || "",
  ).toUpperCase();
  const expectedCurrency = String(paymentDetails.currency || "").toUpperCase();
  const capturedAmount = Number(capture.amount?.value || 0);
  const expectedMaxAmount = Number(paymentDetails.price || 0);

  if (
    capturedCurrency !== expectedCurrency ||
    !Number.isFinite(capturedAmount) ||
    capturedAmount <= 0 ||
    capturedAmount > expectedMaxAmount
  ) {
    throw new Error("PayPal payment amount verification failed");
  }

  const user = await paymentRepo.updatePgPaymentStatusData(
    reqBody.payDbId,
    capture.id,
    true,
  );

  await helper.sendPgPaymentEmail(user);

  const clientData = req ? extractClientData(req) : {};
  paymentTrackingService.trackPgPurchase(
    {
      paymentId: capture.id,
      ...clientData,
    },
    user,
  );

  return {
    status: 200,
    data: {
      status: "success",
      paymtId: capture.id,
      amount: Number(capture.amount?.value || user.price || 0),
      currency: capture.amount?.currency_code || user.currency,
    },
  };
}

function checkoutPaypalForPg(reqBody) {
  return new Promise(async (resolve, reject) => {
    try {
      // Validate the selected appointment date is today or in the future
      const selectedDate = new Date(reqBody.selectedDate);
      let todayDate = new Date();
      todayDate = new Date(
        todayDate.getFullYear(),
        todayDate.getMonth(),
        todayDate.getDate(),
      );
      if (selectedDate < todayDate) {
        return reject({ message: "Date is not correct" });
      }

      const currency = PAYPAL_CURRENCY;
      const amount = formatPayPalAmount(reqBody.price);

      const userData = {
        name: reqBody.name,
        email: reqBody.email,
        phoneNumber: reqBody.phoneNumber,
        courseType: reqBody.courseType,
        price: amount,
        currency: currency,
        selectedDate: reqBody.selectedDate,
        selectedSlot: reqBody.selectedSlot,
        paymentType: "paypal",
      };

      const pay = await paymentRepo.createPgData(userData);

      const order = await callPayPal(
        "post",
        "/v2/checkout/orders",
        {
          intent: "CAPTURE",
          purchase_units: [
            {
              reference_id: `pg_${pay._id}`,
              custom_id: String(pay._id),
              description: `Personal Guidance - ${reqBody.courseType || "Session"}`,
              amount: {
                currency_code: currency,
                value: amount,
              },
            },
          ],
          application_context: {
            brand_name: "Yoga Vidya School",
            shipping_preference: "NO_SHIPPING",
            user_action: "PAY_NOW",
            return_url: getPayPalRedirectUrl("/confirmation"),
            cancel_url: getPayPalRedirectUrl("/checkout/personal-guidance"),
          },
        },
        `pg-create-${pay._id}`,
      );

      const approvalUrl = getPayPalApproveUrl(order);
      if (!order.id || !approvalUrl) {
        throw new Error("PayPal approval URL was not returned");
      }

      await paymentRepo.pgUpdateById(pay._id, { paymentId: order.id });

      return resolve({
        orderId: order.id,
        payDbId: pay._id,
        approvalUrl,
      });
    } catch (error) {
      return reject(error);
    }
  });
}

function getPaypalPaymentResultPg(reqBody, req = null) {
  return new Promise(async (resolve, reject) => {
    try {
      const payDbId = reqBody.payDbId;
      const paypalOrderId = reqBody.paypalOrderId;

      const paymentDetails = await paymentRepo.getPgPaymentDetailsById(payDbId);
      if (!paymentDetails) {
        return resolve({
          status: 404,
          data: { status: "failed", message: "Payment record not found" },
        });
      }

      // Idempotency: already paid — return success without re-capturing
      if (paymentDetails.paymentStatus === "paid") {
        return resolve({
          status: 200,
          data: {
            status: "success",
            paymtId: paymentDetails.paymentId,
            amount: Number(paymentDetails.price || 0),
            currency: paymentDetails.currency,
          },
        });
      }

      if (paymentDetails.paymentId !== paypalOrderId) {
        return resolve({
          status: 400,
          data: { status: "failed", message: "PayPal order mismatch" },
        });
      }

      const order = await getPayPalOrder(paypalOrderId);

      if (order.status === "COMPLETED") {
        const returnData = await completePayPalPgPayment(order, reqBody, req);
        return resolve(returnData);
      }

      if (order.status !== "APPROVED") {
        return resolve({
          status: 200,
          data: { status: "failed", paypalOrderId },
        });
      }

      const capturedOrder = await captureOrderByRequestId(
        paypalOrderId,
        `pg-capture-${payDbId}-${paypalOrderId}`,
      );
      const returnData = await completePayPalPgPayment(capturedOrder, reqBody, req);
      return resolve(returnData);
    } catch (error) {
      return reject(error);
    }
  });
}

async function completePayPalPranaArambhaPayment(order, reqBody, req) {
  const capture = getPayPalCapture(order);
  if (!capture || capture.status !== "COMPLETED") {
    throw new Error("PayPal payment was not completed");
  }

  const paymentDetails = await paymentRepo.getPranaArambhPaymentDetailsById(
    reqBody.payDbId,
  );
  if (!paymentDetails) {
    throw new Error("Payment record not found");
  }

  const capturedCurrency = String(
    capture.amount?.currency_code || "",
  ).toUpperCase();
  const capturedAmount = Number(capture.amount?.value || 0);

  await paymentRepo.updatePranaArambhPaymentUserData(reqBody.payDbId, {
    paymentId: capture.id,
    amount: capturedAmount,
    currency: capturedCurrency,
    paymentStatus: "paid",
  });

  if (reqBody.couponCodeId) {
    await paymentRepo.disableCouponCode(reqBody.couponCodeId);
  }

  const studentId = paymentDetails.studentId;
  const courseId = paymentDetails.courseId
    ? String(paymentDetails.courseId)
    : null;

  if (studentId && courseId) {
    const studentDoc = await studentRepo.getStudentById(studentId);
    if (studentDoc) {
      const existingCourses = (studentDoc.course || []).map((c) => String(c));
      let updatedCourses = existingCourses.includes(courseId)
        ? studentDoc.course
        : [...(studentDoc.course || []), courseId];
      await studentRepo.updateStudentCourse(studentId, updatedCourses);
      const coursetitle = await courseRepo.getCourseById(courseId);
      const date = new Date();
      await helper.sendPranaArambhEmail({
        name: studentDoc.firstName,
        course: coursetitle,
        email: studentDoc.email,
        price: `${capturedAmount} ${capturedCurrency}`,
        date: date.toString(),
        password: studentDoc.password,
      });
    }
  }

  return {
    status: 200,
    data: {
      status: "success",
      paymtId: capture.id,
      amount: capturedAmount,
      currency: capturedCurrency,
    },
  };
}

function checkoutPaypalForPranaArambha(reqBody) {
  return new Promise(async (resolve, reject) => {
    try {
      const currency = PAYPAL_CURRENCY;
      const amount = formatPayPalAmount(reqBody.price);

      const paymentData = {
        courseId: reqBody.courseId,
        studentId: reqBody.studentId,
        paymentStatus: reqBody.paymentStatus || "pending",
        paymentBy: "Paypal",
      };

      const pay = await paymentRepo.createPaymentDetails(paymentData);

      const order = await callPayPal(
        "post",
        "/v2/checkout/orders",
        {
          intent: "CAPTURE",
          purchase_units: [
            {
              reference_id: `prana_arambha_${pay._id}`,
              custom_id: String(pay._id),
              description: "Prana Arambha Payment",
              amount: {
                currency_code: currency,
                value: amount,
              },
            },
          ],
          application_context: {
            brand_name: "Yoga Vidya School",
            shipping_preference: "NO_SHIPPING",
            user_action: "PAY_NOW",
            return_url: getPayPalRedirectUrl("/confirmation"),
            cancel_url: getPayPalRedirectUrl(
              "/checkout/pranayama-course-online-pranarambha",
            ),
          },
        },
        `prana-arambha-create-${pay._id}`,
      );

      const approvalUrl = getPayPalApproveUrl(order);
      if (!order.id || !approvalUrl) {
        throw new Error("PayPal approval URL was not returned");
      }

      await paymentRepo.updatePranaArambhPaymentUserData(pay._id, {
        paymentId: order.id,
      });

      return resolve({
        orderId: order.id,
        payDbId: pay._id,
        approvalUrl,
      });
    } catch (error) {
      return reject(error);
    }
  });
}

function getPaypalPaymentResultPranaArambha(reqBody, req = null) {
  return new Promise(async (resolve, reject) => {
    try {
      const payDbId = reqBody.payDbId;
      const paypalOrderId = reqBody.paypalOrderId;

      const paymentDetails = await paymentRepo.getPranaArambhPaymentDetailsById(payDbId);
      if (!paymentDetails) {
        return resolve({
          status: 404,
          data: { status: "failed", message: "Payment record not found" },
        });
      }

      if (paymentDetails.paymentStatus === "paid") {
        return resolve({
          status: 200,
          data: {
            status: "success",
            paymtId: paymentDetails.paymentId,
            amount: Number(paymentDetails.amount || 0),
            currency: paymentDetails.currency || "USD",
          },
        });
      }

      if (paymentDetails.paymentId !== paypalOrderId) {
        return resolve({
          status: 400,
          data: { status: "failed", message: "PayPal order mismatch" },
        });
      }

      const order = await getPayPalOrder(paypalOrderId);

      if (order.status === "COMPLETED") {
        const returnData = await completePayPalPranaArambhaPayment(order, reqBody, req);
        return resolve(returnData);
      }

      if (order.status !== "APPROVED") {
        return resolve({
          status: 200,
          data: { status: "failed", paypalOrderId },
        });
      }

      const capturedOrder = await captureOrderByRequestId(
        paypalOrderId,
        `prana-arambha-capture-${payDbId}-${paypalOrderId}`,
      );
      const returnData = await completePayPalPranaArambhaPayment(capturedOrder, reqBody, req);
      return resolve(returnData);
    } catch (error) {
      return reject(error);
    }
  });
}

function updatePgStatusForcefully(recordsToRecheck = null) {
  return new Promise(async (resolve, reject) => {
    try {
      const now = new Date();
      const fiveMinutesAhead = new Date(now.getTime() - 1 * 60 * 1000);
      const tenMinutesAhead = new Date(now.getTime() - 10 * 60 * 1000);
      // recordsToRecheck: records handed in by the payment reconcile cron;
      // otherwise the usual time-window query.
      const paymentData = Array.isArray(recordsToRecheck)
        ? recordsToRecheck
        : await paymentRepo.updatePgStatusForcefully(
            tenMinutesAhead.toISOString(),
            fiveMinutesAhead.toISOString(),
          );
      for (const obj of paymentData) {
        // One failing record must not stop the rest of this run.
        try {
          if (obj.paymentType == "stripe") {
            const session = await stripe.checkout.sessions.retrieve(
              obj.paymentId,
            );
            if (session.payment_status == "paid") {
              await paymentRepo.pgUpdateById(obj._id, {
                paymentStatus: "paid",
                isPaymentCheck: true,
              });
              helper.sendPgPaymentEmail(obj);
            } else {
              await paymentRepo.pgUpdateById(obj._id, {
                isPaymentCheck: true,
              });
              await helper.completePgPaymentEmail(obj);
            }
          } else if (obj.paymentType == "paypal") {
            await processPayPalCronPayment(obj, {
              logLabel: "updatePgStatusForcefully",
              getById: (id) => paymentRepo.getPgPaymentDetailsById(id),
              markChecked: (id) =>
                paymentRepo.pgUpdateById(id, { isPaymentCheck: true }),
              captureOrder: (orderId, payDbId) =>
                captureOrderByRequestId(
                  orderId,
                  `pg-capture-${payDbId}-${orderId}`,
                ),
              completePayment: (order, record) =>
                completePayPalPgPayment(
                  order,
                  {
                    payDbId: record._id,
                    paypalOrderId: record.paymentId,
                  },
                  null,
                ),
              sendReminder: (record) => helper.completePgPaymentEmail(record),
            });
          } else {
            const payments = await razorpay.orders.fetchPayments(obj.paymentId);
            if (payments.items && payments.items.length > 0) {
              const payment = payments.items.find((p) => p.status == "captured");
              if (payment && payment.status === "captured") {
                const generatedSignature = crypto
                  .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
                  .update(obj.paymentId + "|" + payment.id)
                  .digest("hex");
                if (
                  generatedSignature === payment.signature ||
                  !payment.signature
                ) {
                  await paymentRepo.pgUpdateById(obj._id, {
                    paymentStatus: "paid",
                    isPaymentCheck: true,
                  });
                  await helper.sendPgPaymentEmail(obj);
                }
              }
            } else {
              await paymentRepo.pgUpdateById(obj._id, {
                isPaymentCheck: true,
              });
              await helper.completePgPaymentEmail(obj);
            }
          }
        } catch (err) {
          console.error(
            `[cron] updatePgStatusForcefully failed for record ${obj?._id}:`,
            err?.message || err,
          );
        }
      }
      resolve(1);
    } catch (error) {
      return reject(error);
    }
  });
}

function checkoutPaypalForSwaraSadhana(reqBody) {
  return new Promise(async (resolve, reject) => {
    try {
      const currency = PAYPAL_CURRENCY;
      const amount = formatPayPalAmount(reqBody.price);
      const userId = reqBody.userId;

      await paymentRepo.webinnerUpdateById(userId, {
        priceId: reqBody.priceId,
        paymentType: "paypal",
      });

      const order = await callPayPal(
        "post",
        "/v2/checkout/orders",
        {
          intent: "CAPTURE",
          purchase_units: [
            {
              reference_id: `swara_${userId}`,
              custom_id: String(userId),
              description: "Swara Sadhana Webinar Payment",
              amount: {
                currency_code: currency,
                value: amount,
              },
            },
          ],
          application_context: {
            brand_name: "Yoga Vidya School",
            shipping_preference: "NO_SHIPPING",
            user_action: "PAY_NOW",
            return_url: getPayPalRedirectUrl("/confirmation"),
            cancel_url: getPayPalRedirectUrl("/checkout/swara-sadhana"),
          },
        },
        `swara-create-${userId}`,
      );

      const approvalUrl = getPayPalApproveUrl(order);
      if (!order.id || !approvalUrl) {
        throw new Error("PayPal approval URL was not returned");
      }

      await paymentRepo.webinnerUpdateById(userId, { paymentId: order.id });

      return resolve({
        orderId: order.id,
        payDbId: userId,
        approvalUrl,
      });
    } catch (error) {
      return reject(error);
    }
  });
}

async function captureSwaraSadhanaPayPalOrder(orderId, payDbId) {
  return callPayPal(
    "post",
    `/v2/checkout/orders/${orderId}/capture`,
    {},
    `swara-capture-${payDbId}-${orderId}`,
  );
}

async function completePayPalSwaraSadhanaPayment(order, reqBody, req) {
  const capture = getPayPalCapture(order);
  if (!capture || capture.status !== "COMPLETED") {
    throw new Error("PayPal payment was not completed");
  }

  const updateData = {
    paymentStatus: "paid",
    paymentId: capture.id,
    refferalCode: "swarayoga@prashantji",
  };
  if (reqBody.isPaymentCheck !== undefined) {
    updateData.isPaymentCheck = reqBody.isPaymentCheck;
  }

  const pay = await paymentRepo.webinnerUpdateById(reqBody.payDbId, updateData);

  const timeSlots = require("../models/TimeSlots");
  const dbTimeSlot = pay.timeSlot
    ? await timeSlots.findOne({ _id: pay.timeSlot })
    : null;
  if (dbTimeSlot) {
    const { startTime, timeBefore } = dbTimeSlot.slotDuration
      ? helper.getTimeBefore(dbTimeSlot.slotDuration)
      : { startTime: "", timeBefore: "" };
    const filePath = path.join(
      __dirname,
      "/../controller/emailTemplate/swarayoga.html",
    );
    if (fs.existsSync(filePath)) {
      const source = fs.readFileSync(filePath, "utf-8").toString();
      const template = handlebars.compile(source);
      const replacements = {
        name: pay.name,
        webinar: pay.webinar,
        whatsappGroupLink: dbTimeSlot.whatsAppGroupLink,
        webinarDate: dbTimeSlot.webinarDate
          ? dbTimeSlot.webinarDate.toDateString()
          : "",
        zoomLink: dbTimeSlot.zoomLink,
        slotDuration: startTime,
        slotStartTenMinBefore: timeBefore,
        email: pay.email,
        password: pay.password,
      };
      const htmlToSend = template(replacements);
      const mailOptions = {
        from: "Yoga Vidya School info@yogavidyaschool.com",
        to: pay.email,
        subject: `${pay.webinar} webinar registration confirmation`,
        replyTo: "info@yogavidyaschool.com",
        html: htmlToSend,
      };
      transporter.sendMail(mailOptions, (err) => {
        if (err) console.error("Error sending Swara Sadhana PayPal email:", err);
      });
    }
  } else {
    await helper.sendSwaraSadhnaEmail(
      {
        name: pay.name,
        webinar: pay.webinar,
        email: pay.email,
        password: pay.password,
      },
      pay.email,
    );
  }

  const clientData = req ? extractClientData(req) : {};
  const payPlain = pay?.toObject ? pay.toObject() : pay;
  if (paymentTrackingService && paymentTrackingService.trackSwaraSadhanaPurchase) {
    paymentTrackingService.trackSwaraSadhanaPurchase(
      {
        paymentId: capture.id,
        ...clientData,
      },
      {
        ...payPlain,
        currency: "USD",
        amount: Number(capture.amount?.value || 0),
      },
    );
  }

  return {
    status: 200,
    data: {
      status: "success",
      paymtId: capture.id,
      amount: Number(capture.amount?.value || 0),
      currency: "USD",
    },
  };
}

function getPaypalPaymentResultSwaraSadhana(reqBody, req = null) {
  return new Promise(async (resolve, reject) => {
    try {
      const payDbId = reqBody.payDbId;
      const paypalOrderId = reqBody.paypalOrderId;

      const paymentDetails = await paymentRepo.getWebinarUserById(payDbId);
      if (!paymentDetails) {
        return resolve({
          status: 404,
          data: { status: "failed", message: "Payment record not found" },
        });
      }

      if (paymentDetails.paymentStatus === "paid") {
        return resolve({
          status: 200,
          data: {
            status: "success",
            paymtId: paymentDetails.paymentId,
            amount: Number(paymentDetails.price || 0),
            currency: "USD",
          },
        });
      }

      if (paymentDetails.paymentId !== paypalOrderId) {
        return resolve({
          status: 400,
          data: { status: "failed", message: "PayPal order mismatch" },
        });
      }

      const order = await getPayPalOrder(paypalOrderId);

      if (order.status === "COMPLETED") {
        const returnData = await completePayPalSwaraSadhanaPayment(
          order,
          reqBody,
          req,
        );
        return resolve(returnData);
      }

      if (order.status !== "APPROVED") {
        return resolve({
          status: 200,
          data: { status: "failed", paypalOrderId },
        });
      }

      const capturedOrder = await captureSwaraSadhanaPayPalOrder(
        paypalOrderId,
        payDbId,
      );
      const returnData = await completePayPalSwaraSadhanaPayment(
        capturedOrder,
        reqBody,
        req,
      );
      return resolve(returnData);
    } catch (error) {
      return reject(error);
    }
  });
}

function checkoutPaypalForPranayamaCertification(reqBody) {
  return new Promise(async (resolve, reject) => {
    try {
      const currency = PAYPAL_CURRENCY;
      const amount = formatPayPalAmount(reqBody.price);
      let pay;
      if (reqBody.id) {
        let data =
          await paymentRepo.getPranayamaCertificationPaymentDetailsById(
            reqBody.id,
          );
        await paymentRepo.updatePranayamaCertificationPayment(
          { price: +data.price + amount, dueAmount: 0 },
          reqBody.id,
        );
        pay = await paymentRepo.getPranayamaCertificationPaymentDetailsById(
          reqBody.id,
        );
      } else {
        let userData = {
          name: reqBody.name,
          email: reqBody.email,
          phoneNumber: reqBody.phoneNumber,
          currency: currency,
          price: amount,
          paymentType: "paypal",
          dueAmount: reqBody.dueAmount || 0,
          month: reqBody.month || "February, 2027",
        };
        pay = await paymentRepo.createPranayamaCertificationData(userData);
      }

      const order = await callPayPal(
        "post",
        "/v2/checkout/orders",
        {
          intent: "CAPTURE",
          purchase_units: [
            {
              reference_id: `PranayamaCert_${pay._id}`,
              custom_id: String(pay._id),
              description: "Pranayama Certification Payment",
              amount: {
                currency_code: currency,
                value: String(amount),
              },
            },
          ],
          application_context: {
            brand_name: "Yoga Vidya School",
            shipping_preference: "NO_SHIPPING",
            user_action: "PAY_NOW",
            return_url: getPayPalRedirectUrl("/confirmation"),
            cancel_url: getPayPalRedirectUrl(
              "/checkout/pranayama-certification",
            ),
          },
        },
        `pranayama-cert-create-${pay._id}`,
      );

      const approvalUrl = getPayPalApproveUrl(order);
      if (!order.id || !approvalUrl) {
        throw new Error("PayPal approval URL was not returned");
      }

      await paymentRepo.updatePranayamaCertificationPayment(
        { paymentId: order.id },
        pay._id,
      );

      return resolve({
        orderId: order.id,
        payDbId: pay._id,
        approvalUrl,
      });
    } catch (error) {
      return reject(error);
    }
  });
}

async function completePayPalPranayamaCertificationPayment(
  order,
  reqBody,
  req,
) {
  const capture = getPayPalCapture(order);
  if (!capture || capture.status !== "COMPLETED") {
    throw new Error("PayPal payment was not completed");
  }

  const user = await paymentRepo.updatePranayamaCertificationData(
    reqBody.payDbId,
    capture.id,
    true,
  );
  await savePranaArambhOnPranayamaCertification(user, reqBody);
  await helper.sendPranayamaCertificationEmail(user, reqBody.password);

  const clientData = req ? extractClientData(req) : {};
  if (
    paymentTrackingService &&
    paymentTrackingService.trackPranayamaCertificationPurchase
  ) {
    paymentTrackingService.trackPranayamaCertificationPurchase(
      {
        paymentId: capture.id,
        ...clientData,
      },
      {
        ...user,
        currency: "USD",
        amount: Number(capture.amount?.value || 0),
      },
    );
  }

  return {
    status: 200,
    data: {
      status: "success",
      paymtId: capture.id,
      amount: Number(capture.amount?.value || user.price || 0),
      currency: user.currency || "USD",
    },
  };
}

function getPaypalPaymentResultPranayamaCertification(reqBody, req = null) {
  return new Promise(async (resolve, reject) => {
    try {
      const payDbId = reqBody.payDbId;
      const paypalOrderId = reqBody.paypalOrderId;

      const paymentDetails =
        await paymentRepo.getPranayamaCertificationPaymentDetailsById(payDbId);
      if (!paymentDetails) {
        return resolve({
          status: 404,
          data: { status: "failed", message: "Payment record not found" },
        });
      }

      if (paymentDetails.paymentStatus === "paid") {
        return resolve({
          status: 200,
          data: {
            status: "success",
            paymtId: paymentDetails.paymentId,
            amount: Number(paymentDetails.price || 0),
            currency: paymentDetails.currency || "USD",
          },
        });
      }

      if (paymentDetails.paymentId !== paypalOrderId) {
        return resolve({
          status: 400,
          data: { status: "failed", message: "PayPal order mismatch" },
        });
      }

      const order = await getPayPalOrder(paypalOrderId);

      if (order.status === "COMPLETED") {
        const returnData = await completePayPalPranayamaCertificationPayment(
          order,
          reqBody,
          req,
        );
        return resolve(returnData);
      }

      if (order.status !== "APPROVED") {
        return resolve({
          status: 200,
          data: { status: "failed", paypalOrderId },
        });
      }

      const capturedOrder = await captureOrderByRequestId(
        paypalOrderId,
        `pranayama-cert-capture-${payDbId}-${paypalOrderId}`,
      );
      const returnData = await completePayPalPranayamaCertificationPayment(
        capturedOrder,
        reqBody,
        req,
      );
      return resolve(returnData);
    } catch (error) {
      return reject(error);
    }
  });
}

// Pranayama Certification had no cron check for Stripe/Razorpay, so a student
// whose browser never returned to /confirmation stayed "pending" forever.
// These do exactly what the checkout-page result functions do on success
// (getStripePaymentResultPranayamaCertification /
// getRazorPaymentResultPranayamaCertification): mark paid with the gateway
// payment id, create the student and send the certification email.
async function completePranayamaCertificationCronPayment(obj, gatewayPaymentId) {
  const password = helper.genratePass(6);
  const user = await paymentRepo.updatePranayamaCertificationData(
    obj._id,
    gatewayPaymentId,
    true,
  );
  await paymentRepo.updatePranayamaCertificationPayment(
    { isPaymentCheck: true },
    obj._id,
  );
  await savePranaArambhOnPranayamaCertification(user, { password });
  await helper.sendPranayamaCertificationEmail(user, password);
}

// Not paid (yet): only mark it checked, like the Pranayama PayPal cron does.
// No "failed" status and no reminder email - neither existed for this course.
function markPranayamaCertificationChecked(id) {
  return paymentRepo.updatePranayamaCertificationPayment(
    { isPaymentCheck: true },
    id,
  );
}

function updatePranayamaCertificationStatusForcefully(recordsToRecheck = null) {
  return new Promise(async (resolve, reject) => {
    try {
      const now = new Date();
      const fiveMinutesAhead = new Date(now.getTime() - 1 * 60 * 1000);
      const tenMinutesAhead = new Date(now.getTime() - 10 * 60 * 1000);
      // recordsToRecheck: records handed in by the payment reconcile cron;
      // otherwise the usual time-window query.
      const paymentData = Array.isArray(recordsToRecheck)
        ? recordsToRecheck
        : await paymentRepo.updatePranayamaCertificationStatusForcefully(
            tenMinutesAhead.toISOString(),
            fiveMinutesAhead.toISOString(),
          );
      for (const obj of paymentData) {
        // One failing record must not stop the rest of this run.
        try {
          if (obj.paymentType == "paypal") {
            const password = helper.genratePass(6);
            await processPayPalCronPayment(obj, {
              logLabel: "updatePranayamaCertificationStatusForcefully",
              getById: (id) =>
                paymentRepo.getPranayamaCertificationPaymentDetailsById(id),
              markChecked: (id) =>
                paymentRepo.updatePranayamaCertificationPayment(
                  { isPaymentCheck: true },
                  id,
                ),
              captureOrder: (orderId, payDbId) =>
                captureOrderByRequestId(
                  orderId,
                  `pranayama-cert-capture-${payDbId}-${orderId}`,
                ),
              completePayment: (order, record) =>
                completePayPalPranayamaCertificationPayment(
                  order,
                  {
                    payDbId: record._id,
                    paypalOrderId: record.paymentId,
                    password,
                  },
                  null,
                ),
            });
          } else if (obj.paymentType == "stripe") {
            if (!obj.paymentId) {
              await markPranayamaCertificationChecked(obj._id);
              continue;
            }
            const session = await stripe.checkout.sessions.retrieve(
              obj.paymentId,
            );
            if (session.payment_status == "paid") {
              await completePranayamaCertificationCronPayment(
                obj,
                session.payment_intent,
              );
            } else {
              await markPranayamaCertificationChecked(obj._id);
            }
          } else if (obj.paymentType == "razorpay") {
            if (!obj.paymentId) {
              await markPranayamaCertificationChecked(obj._id);
              continue;
            }
            const payments = await razorpay.orders.fetchPayments(obj.paymentId);
            const payment = (payments.items || []).find(
              (p) => p.status === "captured",
            );
            if (payment) {
              await completePranayamaCertificationCronPayment(obj, payment.id);
            } else {
              await markPranayamaCertificationChecked(obj._id);
            }
          }
        } catch (err) {
          console.error(
            `[cron] updatePranayamaCertificationStatusForcefully failed for record ${obj?._id}:`,
            err?.message || err,
          );
        }
      }
      resolve(1);
    } catch (error) {
      return reject(error);
    }
  });
}

function checkoutPaypalForPranicPurification(reqBody) {
  return new Promise(async (resolve, reject) => {
    try {
      const currency = PAYPAL_CURRENCY;
      const amount = formatPayPalAmount(reqBody.price);
      let userData = {
        name: reqBody.name,
        email: reqBody.email,
        phoneNumber: reqBody.phoneNumber,
        address: reqBody.address ?? "",
        paymentStatus: "pending",
        price: amount,
        currency: currency,
        courseStartDate: reqBody.courseStartDate || new Date("2027-01-07"),
        courseTimeDuration: reqBody.courseTimeDuration,
        month: reqBody.month || "January, 2027",
        paymentType: "paypal",
      };
      const pay = await paymentRepo.createPranicUserData(userData);

      const order = await callPayPal(
        "post",
        "/v2/checkout/orders",
        {
          intent: "CAPTURE",
          purchase_units: [
            {
              reference_id: `pranic_${pay._id}`,
              custom_id: String(pay._id),
              description: "Pranic Purification Payment",
              amount: {
                currency_code: currency,
                value: String(amount),
              },
            },
          ],
          application_context: {
            brand_name: "Yoga Vidya School",
            shipping_preference: "NO_SHIPPING",
            user_action: "PAY_NOW",
            return_url: getPayPalRedirectUrl("/confirmation"),
            cancel_url: getPayPalRedirectUrl(
              "/checkout/pranic-purification-i",
            ),
          },
        },
        `pranic-create-${pay._id}`,
      );

      const approvalUrl = getPayPalApproveUrl(order);
      if (!order.id || !approvalUrl) {
        throw new Error("PayPal approval URL was not returned");
      }

      await paymentRepo.pranicPurificationUpdateById(pay._id, {
        paymentId: order.id,
      });

      return resolve({
        orderId: order.id,
        payDbId: pay._id,
        approvalUrl,
      });
    } catch (error) {
      return reject(error);
    }
  });
}

async function completePayPalPranicPurificationPayment(order, reqBody, req) {
  const capture = getPayPalCapture(order);
  if (!capture || capture.status !== "COMPLETED") {
    throw new Error("PayPal payment was not completed");
  }

  const user = await paymentRepo.updatePranicUserData(
    reqBody.payDbId,
    capture.id,
    true,
  );
  const couponCode = generateCouponCode(user.name);
  const couponcodeData = {
    code: couponCode,
    slug: constants.SLUG.PRANA_ARAMBH,
    email: user.email,
    studentId: user._id,
  };
  // await paymentRepo.createCouponCodeData(couponcodeData);
  const password = reqBody.password || helper.genratePass(6);
  createPranicPurificationStudent(user, password);
  helper.completePranicPurificationAutomationEmail(user, password);

  const clientData = req ? extractClientData(req) : {};
  if (
    paymentTrackingService &&
    paymentTrackingService.trackPranicPurificationPurchase
  ) {
    paymentTrackingService.trackPranicPurificationPurchase(
      {
        paymentId: capture.id,
        ...clientData,
      },
      user,
    );
  }

  return {
    status: 200,
    data: {
      status: "success",
      paymtId: capture.id,
      amount: Number(capture.amount?.value || 0),
      currency: "USD",
    },
  };
}

function getPaypalPaymentResultPranicPurification(reqBody, req = null) {
  return new Promise(async (resolve, reject) => {
    try {
      const payDbId = reqBody.payDbId;
      const paypalOrderId = reqBody.paypalOrderId;

      if (!payDbId || !paypalOrderId) {
        return resolve({
          status: 400,
          data: { status: "failed", message: "Missing payDbId or paypalOrderId" },
        });
      }

      const paymentDetails =
        await paymentRepo.getPranicPurificationPaymentDetailsById(payDbId);
      if (!paymentDetails) {
        return resolve({
          status: 404,
          data: { status: "failed", message: "Payment record not found" },
        });
      }

      if (paymentDetails.paymentStatus === "paid") {
        return resolve({
          status: 200,
          data: {
            status: "success",
            paymtId: paymentDetails.paymentId,
            amount: Number(paymentDetails.price || 0),
            currency: "USD",
          },
        });
      }

      if (paymentDetails.paymentId !== paypalOrderId) {
        return resolve({
          status: 400,
          data: { status: "failed", message: "PayPal order mismatch" },
        });
      }

      const order = await getPayPalOrder(paypalOrderId);

      if (order.status === "COMPLETED") {
        const returnData = await completePayPalPranicPurificationPayment(
          order,
          reqBody,
          req,
        );
        return resolve(returnData);
      }

      if (order.status !== "APPROVED") {
        return resolve({
          status: 200,
          data: { status: "failed", paypalOrderId },
        });
      }

      const capturedOrder = await captureOrderByRequestId(
        paypalOrderId,
        `pranic-capture-${payDbId}-${paypalOrderId}`,
      );
      const returnData = await completePayPalPranicPurificationPayment(
        capturedOrder,
        reqBody,
        req,
      );
      return resolve(returnData);
    } catch (error) {
      return reject(error);
    }
  });
}

function checkoutPaypalForPranicPurificationII(reqBody) {
  return new Promise(async (resolve, reject) => {
    try {
      const currency = PAYPAL_CURRENCY;
      const amount = formatPayPalAmount(reqBody.price);
      let userData = {
        name: reqBody.name,
        email: reqBody.email,
        phoneNumber: reqBody.phoneNumber,
        address: reqBody.address ?? "",
        paymentStatus: "pending",
        price: amount,
        currency: currency,
        courseStartDate: new Date("2026-05-15T00:00:00"),
        courseTimeDuration: "6.30 PM IST",
        paymentType: "paypal",
      };
      const pay = await paymentRepo.createPranicIIUserData(userData);

      const order = await callPayPal(
        "post",
        "/v2/checkout/orders",
        {
          intent: "CAPTURE",
          purchase_units: [
            {
              reference_id: `pranic_II_${pay._id}`,
              custom_id: String(pay._id),
              description: "Pranic Purification II Payment",
              amount: {
                currency_code: currency,
                value: String(amount),
              },
            },
          ],
          application_context: {
            brand_name: "Yoga Vidya School",
            shipping_preference: "NO_SHIPPING",
            user_action: "PAY_NOW",
            return_url: getPayPalRedirectUrl("/confirmation"),
            cancel_url: getPayPalRedirectUrl(
              "/checkout/pranic-purification-ii",
            ),
          },
        },
        `pranic-II-create-${pay._id}`,
      );

      const approvalUrl = getPayPalApproveUrl(order);
      if (!order.id || !approvalUrl) {
        throw new Error("PayPal approval URL was not returned");
      }

      await paymentRepo.pranicPurificationIIUpdateById(pay._id, {
        paymentId: order.id,
      });

      return resolve({
        orderId: order.id,
        payDbId: pay._id,
        approvalUrl,
      });
    } catch (error) {
      return reject(error);
    }
  });
}

async function completePayPalPranicPurificationIIPayment(order, reqBody, req) {
  const capture = getPayPalCapture(order);
  if (!capture || capture.status !== "COMPLETED") {
    throw new Error("PayPal payment was not completed");
  }

  const user = await paymentRepo.updatePranicIIUserData(
    reqBody.payDbId,
    capture.id,
    true,
  );
  const couponCode = generateCouponCode(user.name);
  const couponcodeData = {
    code: couponCode,
    slug: constants.SLUG.PRANA_ARAMBH,
    email: user.email,
    studentId: user._id,
  };
  // await paymentRepo.createCouponCodeData(couponcodeData);
  const password = reqBody.password || helper.genratePass(6);
  await createPranicPurificationIIStudent(user, password);
  await helper.completePranicPurificationIIAutomationEmail(
    user,
    password,
  );

  const clientData = req ? extractClientData(req) : {};
  if (
    paymentTrackingService &&
    paymentTrackingService.trackPranicPurificationIIPurchase
  ) {
    paymentTrackingService.trackPranicPurificationIIPurchase(
      {
        paymentId: capture.id,
        ...clientData,
      },
      user,
    );
  }

  return {
    status: 200,
    data: {
      status: "success",
      paymtId: capture.id,
      amount: Number(capture.amount?.value || 0),
      currency: "USD",
    },
  };
}

function getPaypalPaymentResultPranicPurificationII(reqBody, req = null) {
  return new Promise(async (resolve, reject) => {
    try {
      const payDbId = reqBody.payDbId;
      const paypalOrderId = reqBody.paypalOrderId;

      if (!payDbId || !paypalOrderId) {
        return resolve({
          status: 400,
          data: { status: "failed", message: "Missing payDbId or paypalOrderId" },
        });
      }

      const paymentDetails =
        await paymentRepo.getPranicPurificationIIPaymentDetailsById(payDbId);
      if (!paymentDetails) {
        return resolve({
          status: 404,
          data: { status: "failed", message: "Payment record not found" },
        });
      }

      if (paymentDetails.paymentStatus === "paid") {
        return resolve({
          status: 200,
          data: {
            status: "success",
            paymtId: paymentDetails.paymentId,
            amount: Number(paymentDetails.price || 0),
            currency: "USD",
          },
        });
      }

      if (paymentDetails.paymentId !== paypalOrderId) {
        return resolve({
          status: 400,
          data: { status: "failed", message: "PayPal order mismatch" },
        });
      }

      const order = await getPayPalOrder(paypalOrderId);

      if (order.status === "COMPLETED") {
        const returnData = await completePayPalPranicPurificationIIPayment(
          order,
          reqBody,
          req,
        );
        return resolve(returnData);
      }

      if (order.status !== "APPROVED") {
        return resolve({
          status: 200,
          data: { status: "failed", paypalOrderId },
        });
      }

      const capturedOrder = await captureOrderByRequestId(
        paypalOrderId,
        `pranic-II-capture-${payDbId}-${paypalOrderId}`,
      );
      const returnData = await completePayPalPranicPurificationIIPayment(
        capturedOrder,
        reqBody,
        req,
      );
      return resolve(returnData);
    } catch (error) {
      return reject(error);
    }
  });
}

module.exports = {
  callPayPal,
  getPayPalApproveUrl,
  updateabc,
  reconcilePendingPayPalPayments,
  reconcilePendingStripeRazorpayPayments,
  checkoutRazorpayForPranicPurification,
  checkoutRazorpayForPranicPurificationII,
  getRazorPaymentResultPranicPurification,
  getRazorPaymentResultPranicPurificationII,
  checkoutStripeForPranicPurification,
  checkoutStripeForPranicPurificationII,
  getCouponCode,
  getRazorpayPaymentResultForPranarambha,
  getPaymentResultPranicPurification,
  getPaymentResultPranicPurificationII,
  disableCouponCode,
  checkoutRazorpayFor200TTC,
  getRazorPaymentResult200TTC,
  checkoutStripeFor200TTC,
  checkoutPaypalFor200TTC,
  getPaypalPaymentResult200TTC,
  getStripePaymentResult200TTC,
  secondInstallmentPaymentMail,
  getPaymentDetailsById,
  checkoutRazorpayRishikesh,
  getRazorPaymentResultRishikesh,
  checkoutStripeForRishikesh,
  getStripePaymentResultRishikesh,
  updatePaymentId200ttc,
  updatePaymentStatusForcefully,
  checkoutRazorpayNewSwarSadhana,
  updateSwaraSadhanaPaymentStatusForcefully,
  checkoutSwarSadhanaStripe,
  checkoutPaypalForSwaraSadhana,
  getPaypalPaymentResultSwaraSadhana,
  checkoutRazorpayForLiveClasses,
  checkoutStripeForLiveClasses,
  updateOnlineSadhanaPaymentStatusForcefully,
  checkoutRazorpayNewPranaarabha,
  checkoutStripe,
  updatePranaArambhPaymentStatusForcefully,
  createPranicPurificationStudent,
  updatePranicPurificationStatusForcefully,
  updateRishikeshStatusForcefully,
  checkoutStripeForBali,
  getStripePaymentResultBali,
  updateBaliStatusForcefully,
  verifyRazorpayPaymentOnlineSadhana,
  verifyStripePaymentOnlineSadhana,
  savePranaArambhOn200TTC,
  createPranicPurificationIIStudent,
  updatePranicPurificationIIStatusForcefully,
  checkoutRazorpayForPranayamaCertification,
  getRazorPaymentResultPranayamaCertification,
  checkoutStripeForPranayamaCertification,
  getStripePaymentResultPranayamaCertification,
  checkoutPaypalForPranayamaCertification,
  getPaypalPaymentResultPranayamaCertification,
  updatePranayamaCertificationStatusForcefully,
  savePranaArambhOnPranayamaCertification,
  checkoutRazorpayRetreat,
  getRazorPaymentResultRetreat,
  checkoutStripeForRetreat,
  getStripePaymentResultRetreat,
  checkoutPaypalForRetreat,
  getPaypalPaymentResultRetreat,
  updateRetreatStatusForcefully,
  checkoutPaypalForRishikesh,
  getPaypalPaymentResultRishikesh,
  checkoutPaypalForBali,
  getPaypalPaymentResultBali,
  checkoutPaypalForLiveClasses,
  getPaypalPaymentResultLiveClasses,
  checkoutRazorpayPg,
  getRazorPaymentResultPg,
  checkoutStripeForPg,
  getStripePaymentResultPg,
  checkoutPaypalForPg,
  getPaypalPaymentResultPg,
  checkoutPaypalForPranaArambha,
  getPaypalPaymentResultPranaArambha,
  updatePgStatusForcefully,
  checkoutPaypalForPranicPurification,
  getPaypalPaymentResultPranicPurification,
  checkoutPaypalForPranicPurificationII,
  getPaypalPaymentResultPranicPurificationII,
  checkoutRazorpayMysoreTTC,
  getRazorPaymentResultMysoreTTC,
  checkoutStripeForMysoreTTC,
  getStripePaymentResultMysoreTTC,
  checkoutPaypalForMysoreTTC,
  getPaypalPaymentResultMysoreTTC,
  updateMysoreStatusForcefully,
};

