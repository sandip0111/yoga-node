"use strict";
const pranicPurificationUsers = require("../models/pranicPurificationUsersModel");
const couponCourse = require("../models/couponCodeModel");
const paymentModel = require("../models/paymentModel");
const twoHundredHourTTCModel = require("../models/twoHundredHourTTCModel");
const rishikeshStudentModel = require("../models/rishikeshStudent");
const webinerUserModel = require("../models/webinarRegiserUserModel");
const liveCoursesCustomerModel = require("../models/liveCoursesCustomerModel");
const baliStudentModel = require("../models/baliStudent");
const constant = require("../helpers/constants.json");
const pranicPurificationUsersIIModel = require("../models/pranicPurificationUserIIModel");
const pranayamaCertificationModel = require("../models/pranayamaCertificationModel");
const retreatStudentModel = require("../models/retreatStudentModel");
const personalGuidanceStudentModel = require("../models/personalGuidanceStudentModel");
const mysoreTTCStudentModel = require("../models/mysoreTTCStudentModel");

function createPranicUserData(userData) {
  return new Promise(async (resolve, reject) => {
    try {
      const data = await pranicPurificationUsers.create(userData);
      return resolve(data);
    } catch (error) {
      return reject(error);
    }
  });
}
function createPranicIIUserData(userData) {
  return new Promise(async (resolve, reject) => {
    try {
      const data = await pranicPurificationUsersIIModel.create(userData);
      return resolve(data);
    } catch (error) {
      return reject(error);
    }
  });
}
function updatePranicUserData(id, paymentId, isPaid) {
  return new Promise(async (resolve, reject) => {
    try {
      let user;
      if (isPaid) {
        user = await pranicPurificationUsers.findOneAndUpdate(
          { _id: id },
          {
            paymentId: paymentId,
            paymentStatus: "paid",
          },
          { new: true },
        );
      } else {
        await pranicPurificationUsers.findOneAndUpdate(
          { _id: id },
          { paymentStatus: constant.PAYMENT_STATUS.PENDING },
        );
      }
      return resolve(user);
    } catch (error) {
      return reject(error);
    }
  });
}
function updatePranicIIUserData(id, paymentId, isPaid) {
  return new Promise(async (resolve, reject) => {
    try {
      let user;
      if (isPaid) {
        user = await pranicPurificationUsersIIModel.findOneAndUpdate(
          { _id: id },
          {
            paymentId: paymentId,
            paymentStatus: "paid",
          },
          { new: true },
        );
      } else {
        await pranicPurificationUsersIIModel.findOneAndUpdate(
          { _id: id },
          { paymentStatus: constant.PAYMENT_STATUS.PENDING },
        );
      }
      return resolve(user);
    } catch (error) {
      return reject(error);
    }
  });
}
function createCouponCodeData(userData) {
  return new Promise(async (resolve, reject) => {
    try {
      const data = await couponCourse.create(userData);
      return resolve(data);
    } catch (error) {
      return reject(error);
    }
  });
}
function getCouponByEmail(data) {
  return new Promise(async (resolve, reject) => {
    try {
      const resultData = await couponCourse
        .findOne(data, { code: 1 })
        .sort({ created: -1 });
      return resolve(resultData);
    } catch (error) {
      return reject(error);
    }
  });
}
function updatePranaArambhPaymentUserData(payDbId, data) {
  return new Promise(async (resolve, reject) => {
    try {
      await paymentModel.findOneAndUpdate({ _id: payDbId }, data);
      return resolve(1);
    } catch (error) {
      return reject(error);
    }
  });
}
function getPaymentDetailsById(id) {
  return new Promise(async (resolve, reject) => {
    try {
      const resultData = await paymentModel.findOne({ _id: id });
      return resolve(resultData);
    } catch (error) {
      return reject(error);
    }
  });
}
function disableCouponCode(id) {
  return new Promise(async (resolve, reject) => {
    try {
      await couponCourse.findOneAndUpdate(
        { _id: id },
        {
          isUsed: true,
        },
      );
      return resolve(1);
    } catch (error) {
      return reject(error);
    }
  });
}
function create200TTCData(userData) {
  return new Promise(async (resolve, reject) => {
    try {
      const data = await twoHundredHourTTCModel.create(userData);
      return resolve(data);
    } catch (error) {
      return reject(error);
    }
  });
}
function update200TTCata(id, paymentId, isPaid, installment, due) {
  return new Promise(async (resolve, reject) => {
    try {
      let user;
      if (isPaid) {
        user = await twoHundredHourTTCModel.findOneAndUpdate(
          { _id: id },
          {
            paymentId: paymentId,
            paymentStatus: "paid",
            installment: installment,
            dueAmount: due,
          },
          { new: true },
        );
      } else {
        await twoHundredHourTTCModel.findOneAndUpdate(
          { _id: id },
          { paymentStatus: "failed" },
        );
      }
      return resolve(user);
    } catch (error) {
      return reject(error);
    }
  });
}
function getCoupondataById(data) {
  return new Promise(async (resolve, reject) => {
    try {
      const resultData = await couponCourse.findOne(data);
      return resolve(resultData);
    } catch (error) {
      return reject(error);
    }
  });
}
function createPaymentDetails(data) {
  return new Promise(async (resolve, reject) => {
    try {
      data = await paymentModel.create(data);
      return resolve(data);
    } catch (error) {
      return reject(error);
    }
  });
}
function secondInstallmentPaymentMail(startDate, endDate) {
  return new Promise(async (resolve, reject) => {
    try {
      const data = await twoHundredHourTTCModel
        .find({
          created: {
            $gte: startDate,
            $lte: endDate,
          },
          dueAmount: { $ne: 0 },
        })
        .lean();
      return resolve(data);
    } catch (error) {
      return reject(error);
    }
  });
}
function getPaymentDetailsById(id) {
  return new Promise(async (resolve, reject) => {
    try {
      const data = await twoHundredHourTTCModel.findById(id).lean();
      return resolve(data);
    } catch (error) {
      return reject(error);
    }
  });
}
function createRishikeshData(userData) {
  return new Promise(async (resolve, reject) => {
    try {
      const data = await rishikeshStudentModel.create(userData);
      return resolve(data);
    } catch (error) {
      return reject(error);
    }
  });
}
function updateRishikeshStudentData(id, paymentId, isPaid) {
  return new Promise(async (resolve, reject) => {
    try {
      let user;
      if (isPaid) {
        user = await rishikeshStudentModel.findOneAndUpdate(
          { _id: id },
          {
            paymentId: paymentId,
            paymentStatus: "paid",
          },
          { new: true },
        );
      } else {
        await rishikeshStudentModel.findOneAndUpdate(
          { _id: id },
          { paymentStatus: "pending" },
        );
      }
      return resolve(user);
    } catch (error) {
      return reject(error);
    }
  });
}
function update200ttcPayment(data, id) {
  return new Promise(async (resolve, reject) => {
    try {
      await twoHundredHourTTCModel.findOneAndUpdate({ _id: id }, data);
      return resolve(1);
    } catch (error) {
      return reject(error);
    }
  });
}
function updatePaymentStatusForcefully(startDate, endDate) {
  return new Promise(async (resolve, reject) => {
    try {
      const data = await twoHundredHourTTCModel
        .find({
          created: {
            $gte: startDate,
            $lte: endDate,
          },
          paymentStatus: { $ne: "paid" },
          isDeleted: false,
          isPaymentCheck: false,
        })
        .lean();
      return resolve(data);
    } catch (error) {
      return reject(error);
    }
  });
}
function webinnerUpdateById(id, data) {
  return new Promise(async (resolve, reject) => {
    try {
      const pay = await webinerUserModel.findOneAndUpdate({ _id: id }, data);
      return resolve(pay);
    } catch (error) {
      return reject(error);
    }
  });
}
function getWebinarUserById(id) {
  return new Promise(async (resolve, reject) => {
    try {
      const pay = await webinerUserModel.findOne({ _id: id });
      return resolve(pay);
    } catch (error) {
      return reject(error);
    }
  });
}
function updateSwaraSadhanaPaymentStatusForcefully(startDate, endDate) {
  return new Promise(async (resolve, reject) => {
    try {
      const data = await webinerUserModel
        .find({
          created: {
            $gte: startDate,
            $lte: endDate,
          },
          paymentStatus: { $ne: "paid" },
          isPaymentCheck: false,
          isDeleted: { $ne: true },
        })
        .lean();
      return resolve(data);
    } catch (error) {
      return reject(error);
    }
  });
}
function liveCourseUpdateById(id, data) {
  return new Promise(async (resolve, reject) => {
    try {
      const pay = await liveCoursesCustomerModel.findOneAndUpdate(
        { _id: id },
        data,
      );
      return resolve(pay);
    } catch (error) {
      return reject(error);
    }
  });
}
function updateOnlineSadhanaPaymentStatusForcefully(startDate, endDate) {
  return new Promise(async (resolve, reject) => {
    try {
      const data = await liveCoursesCustomerModel
        .find({
          created: {
            $gte: startDate,
            $lte: endDate,
          },
          paymentStatus: { $ne: "paid" },
          isPaymentCheck: false,
        })
        .lean();
      return resolve(data);
    } catch (error) {
      return reject(error);
    }
  });
}
function updatePranaArambhPaymentStatusForcefully(startDate, endDate) {
  return new Promise(async (resolve, reject) => {
    try {
      const data = await paymentModel
        .find({
          created: {
            $gte: startDate,
            $lte: endDate,
          },
          paymentStatus: { $ne: "paid" },
          isPaymentCheck: false,
        })
        .lean();
      return resolve(data);
    } catch (error) {
      return reject(error);
    }
  });
}
function updatePranicPurificationStatusForcefully(startDate, endDate) {
  return new Promise(async (resolve, reject) => {
    try {
      const data = await pranicPurificationUsers
        .find({
          created: {
            $gte: startDate,
            $lte: endDate,
          },
          paymentStatus: { $ne: "paid" },
          isPaymentCheck: false,
        })
        .lean();
      return resolve(data);
    } catch (error) {
      return reject(error);
    }
  });
}
function updatePranicPurificationIIStatusForcefully(startDate, endDate) {
  return new Promise(async (resolve, reject) => {
    try {
      const data = await pranicPurificationUsersIIModel
        .find({
          created: {
            $gte: startDate,
            $lte: endDate,
          },
          paymentStatus: { $ne: "paid" },
          isPaymentCheck: false,
        })
        .lean();
      return resolve(data);
    } catch (error) {
      return reject(error);
    }
  });
}
function pranicPurificationUpdateById(id, data) {
  return new Promise(async (resolve, reject) => {
    try {
      const pay = await pranicPurificationUsers.findOneAndUpdate(
        { _id: id },
        data,
      );
      return resolve(pay);
    } catch (error) {
      return reject(error);
    }
  });
}
function pranicPurificationIIUpdateById(id, data) {
  return new Promise(async (resolve, reject) => {
    try {
      const pay = await pranicPurificationUsersIIModel.findOneAndUpdate(
        { _id: id },
        data,
      );
      return resolve(pay);
    } catch (error) {
      return reject(error);
    }
  });
}
function rishikeshUpdateById(id, data) {
  return new Promise(async (resolve, reject) => {
    try {
      const pay = await rishikeshStudentModel.findOneAndUpdate(
        { _id: id },
        data,
      );
      return resolve(pay);
    } catch (error) {
      return reject(error);
    }
  });
}
function updateRishikeshStatusForcefully(startDate, endDate) {
  return new Promise(async (resolve, reject) => {
    try {
      const data = await rishikeshStudentModel
        .find({
          created: {
            $gte: startDate,
            $lte: endDate,
          },
          paymentStatus: { $ne: "paid" },
          isPaymentCheck: false,
        })
        .lean();
      return resolve(data);
    } catch (error) {
      return reject(error);
    }
  });
}
function createBaliData(userData) {
  return new Promise(async (resolve, reject) => {
    try {
      const data = await baliStudentModel.create(userData);
      return resolve(data);
    } catch (error) {
      return reject(error);
    }
  });
}
function baliUpdateById(id, data) {
  return new Promise(async (resolve, reject) => {
    try {
      const pay = await baliStudentModel.findOneAndUpdate({ _id: id }, data);
      return resolve(pay);
    } catch (error) {
      return reject(error);
    }
  });
}
function updateBaliStudentData(id, paymentId, isPaid) {
  return new Promise(async (resolve, reject) => {
    try {
      let user;
      if (isPaid) {
        user = await baliStudentModel.findOneAndUpdate(
          { _id: id },
          {
            paymentId: paymentId,
            paymentStatus: "paid",
          },
          { new: true },
        );
      } else {
        await baliStudentModel.findOneAndUpdate(
          { _id: id },
          { paymentStatus: "pending" },
        );
      }
      return resolve(user);
    } catch (error) {
      return reject(error);
    }
  });
}
function updateBaliStatusForcefully(startDate, endDate) {
  return new Promise(async (resolve, reject) => {
    try {
      const data = await baliStudentModel
        .find({
          created: {
            $gte: startDate,
            $lte: endDate,
          },
          paymentStatus: { $ne: "paid" },
          isPaymentCheck: false,
        })
        .lean();
      return resolve(data);
    } catch (error) {
      return reject(error);
    }
  });
}
function getOneFromLiveCourse(id) {
  return new Promise(async (resolve, reject) => {
    try {
      const obj = await liveCoursesCustomerModel.findOne({
        _id: id,
      });
      return resolve(obj);
    } catch (error) {
      return reject(error);
    }
  });
}
function createPranayamaCertificationData(userData) {
  return new Promise(async (resolve, reject) => {
    try {
      const data = await pranayamaCertificationModel.create(userData);
      return resolve(data);
    } catch (error) {
      return reject(error);
    }
  });
}
function updatePranayamaCertificationData(id, paymentId, isPaid) {
  return new Promise(async (resolve, reject) => {
    try {
      let user;
      if (isPaid) {
        user = await pranayamaCertificationModel.findOneAndUpdate(
          { _id: id },
          {
            paymentId: paymentId,
            paymentStatus: "paid",
          },
          { new: true },
        );
      } else {
        await pranayamaCertificationModel.findOneAndUpdate(
          { _id: id },
          { paymentStatus: "failed" },
        );
      }
      return resolve(user);
    } catch (error) {
      return reject(error);
    }
  });
}
function updatePranayamaCertificationPayment(data, id) {
  return new Promise(async (resolve, reject) => {
    try {
      await pranayamaCertificationModel.findOneAndUpdate({ _id: id }, data);
      return resolve(1);
    } catch (error) {
      return reject(error);
    }
  });
}
function getPranayamaCertificationPaymentDetailsById(id) {
  return new Promise(async (resolve, reject) => {
    try {
      const data = await pranayamaCertificationModel.findById(id).lean();
      return resolve(data);
    } catch (error) {
      return reject(error);
    }
  });
}
function updatePranayamaCertificationStatusForcefully(startDate, endDate) {
  return new Promise(async (resolve, reject) => {
    try {
      const data = await pranayamaCertificationModel
        .find({
          created: {
            $gte: startDate,
            $lte: endDate,
          },
          paymentType: "paypal",
          paymentStatus: { $ne: "paid" },
          isPaymentCheck: false,
        })
        .lean();
      return resolve(data);
    } catch (error) {
      return reject(error);
    }
  });
}
function createRetreatData(userData) {
  return new Promise(async (resolve, reject) => {
    try {
      const data = await retreatStudentModel.create(userData);
      return resolve(data);
    } catch (error) {
      return reject(error);
    }
  });
}
function retreatUpdateById(id, data) {
  return new Promise(async (resolve, reject) => {
    try {
      const pay = await retreatStudentModel.findOneAndUpdate({ _id: id }, data);
      return resolve(pay);
    } catch (error) {
      return reject(error);
    }
  });
}
function updateRetreatePaymentStatusData(id, paymentId, isPaid) {
  return new Promise(async (resolve, reject) => {
    try {
      let user;
      if (isPaid) {
        user = await retreatStudentModel.findOneAndUpdate(
          { _id: id },
          {
            paymentId: paymentId,
            paymentStatus: "paid",
          },
          { new: true },
        );
      } else {
        await retreatStudentModel.findOneAndUpdate(
          { _id: id },
          { paymentStatus: "pending" },
        );
      }
      return resolve(user);
    } catch (error) {
      return reject(error);
    }
  });
}
function updateRetreatStatusForcefully(startDate, endDate) {
  return new Promise(async (resolve, reject) => {
    try {
      const data = await retreatStudentModel
        .find({
          created: {
            $gte: startDate,
            $lte: endDate,
          },
          paymentStatus: { $ne: "paid" },
          isPaymentCheck: false,
          isDeleted: false,
        })
        .lean();
      return resolve(data);
    } catch (error) {
      return reject(error);
    }
  });
}
function getRetreatPaymentDetailsById(id) {
  return new Promise(async (resolve, reject) => {
    try {
      const data = await retreatStudentModel.findById(id).lean();
      return resolve(data);
    } catch (error) {
      return reject(error);
    }
  });
}
function getRishikeshPaymentDetailsById(id) {
  return new Promise(async (resolve, reject) => {
    try {
      const data = await rishikeshStudentModel.findById(id).lean();
      return resolve(data);
    } catch (error) {
      return reject(error);
    }
  });
}
function getBaliPaymentDetailsById(id) {
  return new Promise(async (resolve, reject) => {
    try {
      const data = await baliStudentModel.findById(id).lean();
      return resolve(data);
    } catch (error) {
      return reject(error);
    }
  });
}
function createPgData(userData) {
  return new Promise(async (resolve, reject) => {
    try {
      const data = await personalGuidanceStudentModel.create(userData);
      return resolve(data);
    } catch (error) {
      return reject(error);
    }
  });
}
function pgUpdateById(id, data) {
  return new Promise(async (resolve, reject) => {
    try {
      const pay = await personalGuidanceStudentModel.findOneAndUpdate(
        { _id: id },
        data,
      );
      return resolve(pay);
    } catch (error) {
      return reject(error);
    }
  });
}
function updatePgPaymentStatusData(id, paymentId, isPaid) {
  return new Promise(async (resolve, reject) => {
    try {
      let user;
      if (isPaid) {
        user = await personalGuidanceStudentModel.findOneAndUpdate(
          { _id: id },
          {
            paymentId: paymentId,
            paymentStatus: "paid",
          },
          { new: true },
        );
      } else {
        await personalGuidanceStudentModel.findOneAndUpdate(
          { _id: id },
          { paymentStatus: "pending" },
        );
      }
      return resolve(user);
    } catch (error) {
      return reject(error);
    }
  });
}
function getPgPaymentDetailsById(id) {
  return new Promise(async (resolve, reject) => {
    try {
      const data = await personalGuidanceStudentModel.findById(id).lean();
      return resolve(data);
    } catch (error) {
      return reject(error);
    }
  });
}
function getPranaArambhPaymentDetailsById(id) {
  return new Promise(async (resolve, reject) => {
    try {
      const data = await paymentModel.findById(id).lean();
      return resolve(data);
    } catch (error) {
      return reject(error);
    }
  });
}
function updatePgStatusForcefully(startDate, endDate) {
  return new Promise(async (resolve, reject) => {
    try {
      const data = await personalGuidanceStudentModel
        .find({
          created: {
            $gte: startDate,
            $lte: endDate,
          },
          paymentStatus: { $ne: "paid" },
          isPaymentCheck: false,
          isDeleted: false,
        })
        .lean();
      return resolve(data);
    } catch (error) {
      return reject(error);
    }
  });
}
function getPranicPurificationPaymentDetailsById(id) {
  return new Promise(async (resolve, reject) => {
    try {
      const data = await pranicPurificationUsers.findById(id).lean();
      return resolve(data);
    } catch (error) {
      return reject(error);
    }
  });
}
function getPranicPurificationIIPaymentDetailsById(id) {
  return new Promise(async (resolve, reject) => {
    try {
      const data = await pranicPurificationUsersIIModel.findById(id).lean();
      return resolve(data);
    } catch (error) {
      return reject(error);
    }
  });
}
function createMysoreTTCData(userData) {
  return new Promise(async (resolve, reject) => {
    try {
      const data = await mysoreTTCStudentModel.create(userData);
      return resolve(data);
    } catch (error) {
      return reject(error);
    }
  });
}
function updateMysoreTTCStudentData(id, paymentId, isPaid) {
  return new Promise(async (resolve, reject) => {
    try {
      let user;
      if (isPaid) {
        user = await mysoreTTCStudentModel.findOneAndUpdate(
          { _id: id },
          {
            paymentId: paymentId,
            paymentStatus: "paid",
          },
          { new: true },
        );
      } else {
        await mysoreTTCStudentModel.findOneAndUpdate(
          { _id: id },
          { paymentStatus: "pending" },
        );
      }
      return resolve(user);
    } catch (error) {
      return reject(error);
    }
  });
}
function mysoreTTCUpdateById(id, data) {
  return new Promise(async (resolve, reject) => {
    try {
      const pay = await mysoreTTCStudentModel.findOneAndUpdate(
        { _id: id },
        data,
      );
      return resolve(pay);
    } catch (error) {
      return reject(error);
    }
  });
}
function getMysoreTTCPaymentDetailsById(id) {
  return new Promise(async (resolve, reject) => {
    try {
      const data = await mysoreTTCStudentModel.findById(id).lean();
      return resolve(data);
    } catch (error) {
      return reject(error);
    }
  });
}
function updateMysoreStatusForcefully(startDate, endDate) {
  return new Promise(async (resolve, reject) => {
    try {
      const data = await mysoreTTCStudentModel
        .find({
          created: {
            $gte: startDate,
            $lte: endDate,
          },
          paymentStatus: { $ne: "paid" },
          isPaymentCheck: false,
        })
        .lean();
      return resolve(data);
    } catch (error) {
      return reject(error);
    }
  });
}
//#region PayPal reconciliation
// Where each course keeps its PayPal payment records. Prana Arambha lives in the
// shared `payments` collection, uses `paymentBy: "Paypal"` and identifies the
// buyer by studentId; every other course uses `paymentType: "paypal"` + email.
const PAYPAL_RECONCILE_SOURCES = {
  twoHundredTTC: {
    model: twoHundredHourTTCModel,
    filter: { paymentType: "paypal" },
    buyerField: "email",
  },
  liveClasses: {
    model: liveCoursesCustomerModel,
    filter: { paymentType: "paypal" },
    buyerField: "email",
  },
  swaraSadhana: {
    model: webinerUserModel,
    filter: { paymentType: "paypal" },
    buyerField: "email",
  },
  pranaArambha: {
    model: paymentModel,
    filter: { paymentBy: "Paypal" },
    buyerField: "studentId",
  },
  pranicPurification: {
    model: pranicPurificationUsers,
    filter: { paymentType: "paypal" },
    buyerField: "email",
  },
  pranicPurificationII: {
    model: pranicPurificationUsersIIModel,
    filter: { paymentType: "paypal" },
    buyerField: "email",
  },
  pranayamaCertification: {
    model: pranayamaCertificationModel,
    filter: { paymentType: "paypal" },
    buyerField: "email",
  },
  rishikesh: {
    model: rishikeshStudentModel,
    filter: { paymentType: "paypal" },
    buyerField: "email",
  },
  bali: {
    model: baliStudentModel,
    filter: { paymentType: "paypal" },
    buyerField: "email",
  },
  mysoreTTC: {
    model: mysoreTTCStudentModel,
    filter: { paymentType: "paypal" },
    buyerField: "email",
  },
  retreat: {
    model: retreatStudentModel,
    filter: { paymentType: "paypal" },
    buyerField: "email",
  },
  personalGuidance: {
    model: personalGuidanceStudentModel,
    filter: { paymentType: "paypal" },
    buyerField: "email",
  },
};

function getPayPalReconcileSourceKeys() {
  return Object.keys(PAYPAL_RECONCILE_SOURCES);
}

// Unpaid PayPal records with an order id, created inside [startDate, endDate].
// Deliberately ignores isPaymentCheck: the per-course crons set it after a
// single early look, which is exactly how paid orders got stuck as pending.
async function getUnpaidPayPalPayments(sourceKey, startDate, endDate) {
  const source = PAYPAL_RECONCILE_SOURCES[sourceKey];
  if (!source) {
    throw new Error(`Unknown PayPal reconcile source: ${sourceKey}`);
  }
  return source.model
    .find({
      ...source.filter,
      isDeleted: { $ne: true },
      paymentStatus: { $ne: "paid" },
      paymentId: { $exists: true, $nin: [null, ""] },
      created: { $gte: startDate, $lte: endDate },
    })
    .sort({ created: 1 })
    .lean();
}

// True when the same buyer already has a paid record for this course created
// after `record` - i.e. they retried and paid on a different order.
async function hasNewerPaidPayment(sourceKey, record) {
  const source = PAYPAL_RECONCILE_SOURCES[sourceKey];
  const buyer = record?.[source?.buyerField];
  if (!source || !buyer || !record.created) {
    return false;
  }
  const match = await source.model.exists({
    _id: { $ne: record._id },
    [source.buyerField]: buyer,
    paymentStatus: "paid",
    created: { $gt: record.created },
  });
  return !!match;
}
//#endregion

//#region Stripe / Razorpay reconciliation
// How each course marks its Stripe and Razorpay records. These mirror the
// branches of the per-course crons: Stripe = paymentType "stripe"; Razorpay =
// anything that is not stripe/paypal/admin (the crons' `else` branch, which
// also covers records with no paymentType). Prana Arambha uses paymentBy
// "Stripe" / "Razor". Bali takes no Razorpay payments (its cron has no branch).
const GATEWAY_RECONCILE_FILTERS = {
  stripe: {
    default: { paymentType: "stripe" },
    pranaArambha: { paymentBy: "Stripe" },
  },
  razorpay: {
    default: { paymentType: { $nin: ["stripe", "paypal", "admin"] } },
    pranaArambha: { paymentBy: { $nin: ["Stripe", "Paypal"] } },
    bali: null,
  },
};

// Pending Stripe/Razorpay records whose gateway id starts with idPrefix
// (Stripe "cs_live_"/"cs_test_" session, Razorpay "order_"), created inside
// [startDate, endDate]. Only "pending": several crons treat any other status
// as "send a reminder", and a "failed" record was decided on purpose.
async function getPendingGatewayPayments(
  sourceKey,
  gateway,
  idPrefix,
  startDate,
  endDate,
) {
  const source = PAYPAL_RECONCILE_SOURCES[sourceKey];
  const gatewayFilters = GATEWAY_RECONCILE_FILTERS[gateway];
  if (!source || !gatewayFilters) {
    throw new Error(`Unknown reconcile source/gateway: ${sourceKey}/${gateway}`);
  }
  const filter =
    sourceKey in gatewayFilters
      ? gatewayFilters[sourceKey]
      : gatewayFilters.default;
  if (!filter) {
    return [];
  }
  return source.model
    .find({
      ...filter,
      isDeleted: { $ne: true },
      paymentStatus: "pending",
      paymentId: { $regex: `^${idPrefix}` },
      created: { $gte: startDate, $lte: endDate },
    })
    .sort({ created: 1 })
    .lean();
}

async function getReconcilePaymentStatus(sourceKey, id) {
  const source = PAYPAL_RECONCILE_SOURCES[sourceKey];
  if (!source) {
    return null;
  }
  const doc = await source.model.findById(id).select("paymentStatus").lean();
  return doc ? doc.paymentStatus : null;
}
//#endregion

module.exports = {
  getPayPalReconcileSourceKeys,
  getUnpaidPayPalPayments,
  hasNewerPaidPayment,
  getPendingGatewayPayments,
  getReconcilePaymentStatus,
  createPranicUserData,
  updatePranicUserData,
  createCouponCodeData,
  getCouponByEmail,
  updatePranaArambhPaymentUserData,
  getPaymentDetailsById,
  disableCouponCode,
  create200TTCData,
  update200TTCata,
  getCoupondataById,
  createPaymentDetails,
  secondInstallmentPaymentMail,
  createRishikeshData,
  updateRishikeshStudentData,
  update200ttcPayment,
  updatePaymentStatusForcefully,
  webinnerUpdateById,
  getWebinarUserById,
  updateSwaraSadhanaPaymentStatusForcefully,
  liveCourseUpdateById,
  updateOnlineSadhanaPaymentStatusForcefully,
  updatePranaArambhPaymentStatusForcefully,
  updatePranicPurificationStatusForcefully,
  pranicPurificationUpdateById,
  rishikeshUpdateById,
  updateRishikeshStatusForcefully,
  createBaliData,
  baliUpdateById,
  updateBaliStudentData,
  updateBaliStatusForcefully,
  getOneFromLiveCourse,
  createPranicIIUserData,
  pranicPurificationIIUpdateById,
  updatePranicIIUserData,
  updatePranicPurificationIIStatusForcefully,
  createPranayamaCertificationData,
  updatePranayamaCertificationData,
  updatePranayamaCertificationPayment,
  getPranayamaCertificationPaymentDetailsById,
  updatePranayamaCertificationStatusForcefully,
  createRetreatData,
  retreatUpdateById,
  updateRetreatePaymentStatusData,
  updateRetreatStatusForcefully,
  getRetreatPaymentDetailsById,
  getRishikeshPaymentDetailsById,
  getBaliPaymentDetailsById,
  createPgData,
  pgUpdateById,
  updatePgPaymentStatusData,
  getPgPaymentDetailsById,
  getPranaArambhPaymentDetailsById,
  updatePgStatusForcefully,
  getPranicPurificationPaymentDetailsById,
  getPranicPurificationIIPaymentDetailsById,
  createMysoreTTCData,
  updateMysoreTTCStudentData,
  mysoreTTCUpdateById,
  getMysoreTTCPaymentDetailsById,
  updateMysoreStatusForcefully,
};

