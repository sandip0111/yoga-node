require("dotenv").config();
const express = require("express");
const mongoose = require("mongoose");
// const https = require('https');
const fs = require("fs");
const app = express();
const adminRoutes = require("./routes/adminRoutes");
var cors = require("cors");
const bodyParser = require("body-parser");
const path = require("path");
const cron = require("node-cron");
const paymentService = require("./services/paymentService");
const courseService = require("./services/courseService");
const studentService = require("./services/studentService");
const emailSchedulerService = require("./services/emailSchedulerService");

//middleware
app.use(express.json({ limit: "1000mb" }));
app.use(cors());
app.use(bodyParser.urlencoded({ limit: "1000mb", extended: true }));
app.use("/public", express.static(path.join(__dirname, "public")));

const username = "yogavidyauser";
const password = "l8eqBG0xIWFDUhD9";
const appName = "yogavidya";

mongoose
  .connect(
    `mongodb://${username}:${password}@ac-un8jerx-shard-00-00.oqcuqk9.mongodb.net:27017,ac-un8jerx-shard-00-01.oqcuqk9.mongodb.net:27017,ac-un8jerx-shard-00-02.oqcuqk9.mongodb.net:27017/yogavidya_db?ssl=true&replicaSet=atlas-pfm564-shard-0&authSource=admin&appName=${appName}`,
  )
  .then((result) => {
    console.log("Database connected");
    const server = app.listen(3000);
    server.timeout = 600000; // 10 minutes timeout for large video uploads
    startCronJobs();
  })
  .catch((error) => {
    console.log(error);
  });

//#region cron jobs
// Crons run by default (as on the server). This app talks to the PRODUCTION
// database, so set DISABLE_CRONS=true in a local .env to stop a dev machine
// from capturing payments or sending student emails.
const runningJobs = new Set();

// Runs one job: skips it if the previous run is still busy (no overlapping
// captures/emails) and catches errors so a failing job can neither crash the
// process (unhandled rejection) nor stop the other jobs.
async function runJob(name, job) {
  if (runningJobs.has(name)) {
    return;
  }
  runningJobs.add(name);
  try {
    await job();
  } catch (error) {
    console.error(`[cron] ${name} failed:`, error?.message || error);
  } finally {
    runningJobs.delete(name);
  }
}

function startCronJobs() {
  if (process.env.DISABLE_CRONS === "true") {
    console.log("[cron] DISABLE_CRONS=true - cron jobs are not scheduled");
    return;
  }

  const everyMinuteJobs = {
    updatePaymentStatusForcefully: () =>
      paymentService.updatePaymentStatusForcefully(),
    updateSwaraSadhanaPaymentStatusForcefully: () =>
      paymentService.updateSwaraSadhanaPaymentStatusForcefully(),
    updateOnlineSadhanaPaymentStatusForcefully: () =>
      paymentService.updateOnlineSadhanaPaymentStatusForcefully(),
    updatePranaArambhPaymentStatusForcefully: () =>
      paymentService.updatePranaArambhPaymentStatusForcefully(),
    changeCourseStatusToOngoing: () =>
      courseService.changeCourseStatusToOngoing(),
    get24HoursPranicPurificationMailAfterPayment: () =>
      studentService.get24HoursPranicPurificationMailAfterPayment(),
    updatePranicPurificationStatusForcefully: () =>
      paymentService.updatePranicPurificationStatusForcefully(),
    updatePranicPurificationIIStatusForcefully: () =>
      paymentService.updatePranicPurificationIIStatusForcefully(),
    updateRishikeshStatusForcefully: () =>
      paymentService.updateRishikeshStatusForcefully(),
    updateBaliStatusForcefully: () =>
      paymentService.updateBaliStatusForcefully(),
    updateRetreatStatusForcefully: () =>
      paymentService.updateRetreatStatusForcefully(),
    updatePgStatusForcefully: () => paymentService.updatePgStatusForcefully(),
    updateMysoreStatusForcefully: () =>
      paymentService.updateMysoreStatusForcefully(),
    updatePranayamaCertificationStatusForcefully: () =>
      paymentService.updatePranayamaCertificationStatusForcefully(),
  };

  cron.schedule("*/1 * * * *", () => {
    for (const [name, job] of Object.entries(everyMinuteJobs)) {
      runJob(name, job);
    }
  });

  // Safety net for PayPal: re-checks every unpaid PayPal order (all courses)
  // until PayPal says it is paid, instead of the single early check above.
  cron.schedule("*/15 * * * *", () => {
    runJob("reconcilePendingPayPalPayments", () =>
      paymentService.reconcilePendingPayPalPayments(),
    );
  });

  // Same safety net for Stripe and Razorpay (all courses): pending payments the
  // gateway reports as paid are completed through each course's own cron logic.
  // Offset by 7 minutes so it never starts together with the PayPal pass.
  cron.schedule("7-59/15 * * * *", () => {
    runJob("reconcilePendingStripeRazorpayPayments", () =>
      paymentService.reconcilePendingStripeRazorpayPayments(),
    );
  });

  cron.schedule("0 * * * *", () => {
    runJob("emailScheduler", () => emailSchedulerService.startScheduler());
  });

  // Disabled on purpose:
  // - secondInstallmentPaymentMail (daily) was already switched off.
  // - updateabc is a one-off debug script that only logs.
  // cron.schedule("0 0 * * *", () =>
  //   runJob("secondInstallmentPaymentMail", () =>
  //     paymentService.secondInstallmentPaymentMail(),
  //   ),
  // );

  console.log("[cron] cron jobs scheduled");
}
//#endregion
//#region routes
app.use("/api/v1", adminRoutes);

const certPath = "/etc/letsencrypt/live/yogavidyaschool.com";
// https.createServer( {
//     key: fs.readFileSync(`${certPath}/privkey.pem`),
//     cert: fs.readFileSync(`${certPath}/fullchain.pem`),
//   },app)
//   .listen(3000, ()=>{
//     console.log('server is runing at port 3000')
// });
