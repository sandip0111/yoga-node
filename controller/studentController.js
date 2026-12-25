const Student = require("../models/StudentModel");
const WebinarRegisterUser = require("../models/webinarRegiserUserModel");
const fs = require("fs");
const path = require("path");
const handlebars = require("handlebars");
const transporter = require("../helpers/nodemail");
const courseModel = require("../models/courseModel");
const liveCoursesCustomerModel = require("../models/liveCoursesCustomerModel");
const studentService = require("../services/studentService");
const paymentService = require("../services/paymentService");
const constant = require("../helpers/constants.json");
module.exports = {
  createUpdateStudent: async function (req, res) {
    {
      try {
        const result = await studentService.createUpdateStudent(req.body);
        res.status(200).json(result);
      } catch (err) {
        res.status(400).json({ err });
      }
    }
  },

  getAllLiveClassStudent: async function (req, res) {
    try {
      const result = await studentService.getAllLiveClassStudent(req.body);
      res
        .status(200)
        .json({ data: result.studentList, total: result.totalData });
    } catch (err) {
      res.status(500).json({ error: err });
    }
  },

  getAllBreathDetoxStudent: async function (req, res) {
    try {
      const result = await studentService.getAllBreathDtoxStudent(req.body);
      res
        .status(200)
        .json({ data: result.studentList, total: result.totalStudent });
    } catch (err) {
      res.status(500).json({ error: err });
    }
  },

  getAllFoundationOfSpiritualityStudent: async function (req, res) {
    try {
      const result = await studentService.getAllFoundationOfSpiritualityStudent(
        req.body,
      );
      res
        .status(200)
        .json({ data: result.studentList, total: result.totalStudent });
    } catch (err) {
      res.status(500).json({ error: err });
    }
  },

  getAllStudentCourseListAndCount: async function (req, res) {
    try {
      let size = req.body.size || 10;
      let pageNo = req.body.pageNo || 1;
      const skip = Number(size * (pageNo - 1));
      let search = req.body.searchText;
      const limit = Number(size) || 0;
      const courseMapping = {
        "6a00abfc9a6ce5ba990f5e6f": "Pranayama",
        "6a00ae5a73d17e5a08d3f6ce": "Breath Detox",
        "6a00b0e4f994cf05f7c07786": "Foundation Of Spirituality",
      };
      // Global Search Filter (Regex for partial matching)
      const searchFilter = search
        ? {
            $or: [
              { firstName: { $regex: search, $options: "i" } },
              { lastName: { $regex: search, $options: "i" } },
              { city: { $regex: search, $options: "i" } },
              { phoneNumber: { $regex: search, $options: "i" } },
            ],
          }
        : {};

      const studentData = await Student.aggregate([
        { $match: searchFilter },
        { $unwind: { path: "$course", preserveNullAndEmptyArrays: true } },
        {
          $group: {
            _id: { email: "$email", courseId: "$course" },
            firstName: { $first: "$firstName" },
            lastName: { $first: "$lastName" },
            city: { $first: "$city" },
            phoneNumber: { $first: "$phoneNumber" },
            created: { $first: "$created" },
            isActive: { $first: "$isActive" },
            source: { $first: "$source" },
            enrollmentDate: { $first: "$enrollmentDate" },
            sentEmail: { $first: "$sentEmail" },
            courseCount: { $sum: 1 },
          },
        },
        {
          $group: {
            _id: "$_id.email",
            firstName: { $first: "$firstName" },
            lastName: { $first: "$lastName" },
            city: { $first: "$city" },
            phoneNumber: { $first: "$phoneNumber" },
            created: { $first: "$created" },
            isActive: { $first: "$isActive" },
            source: { $first: "$source" },
            enrollmentDate: { $first: "$enrollmentDate" },
            sentEmail: { $first: "$sentEmail" },
            courses: {
              $push: {
                id: "$_id.courseId",
                name: { $literal: "" },
                count: "$courseCount",
              },
            },
          },
        },
      ]);

      const liveCoursesData = await liveCoursesCustomerModel.aggregate([
        { $match: searchFilter },
        { $unwind: { path: "$courses", preserveNullAndEmptyArrays: true } },
        {
          $group: {
            _id: { email: "$email", title: "$courses.title" },
            firstName: { $first: "$name" },
            phoneNumber: { $first: "$phone" },
            created: { $first: "$created" },
            courseCount: { $sum: { $toInt: "$courses.quantity" } },
          },
        },
        {
          $group: {
            _id: "$_id.email",
            firstName: { $first: "$firstName" },
            phoneNumber: { $first: "$phoneNumber" },
            created: { $first: "$created" },
            courses: {
              $push: {
                name: "$_id.title",
                count: "$courseCount",
              },
            },
          },
        },
      ]);

      const combinedData = new Map();

      // Merge Student Data
      studentData.forEach((student) => {
        combinedData.set(student._id, {
          email: student._id,
          firstName: student.firstName,
          lastName: student.lastName,
          city: student.city,
          phoneNumber: student.phoneNumber,
          created: student.created,
          isActive: student.isActive,
          source: student.source,
          enrollmentDate: student.enrollmentDate,
          sentEmail: student.sentEmail,
          courses: student.courses.map((course) => ({
            id: course.id,
            name: courseMapping[course.id] || "Unknown Course",
            count: course.count,
          })),
        });
      });

      liveCoursesData.forEach((liveCustomer) => {
        if (combinedData.has(liveCustomer._id)) {
          // Merge courses if email exists in studentData
          const existingData = combinedData.get(liveCustomer._id);
          existingData.courses = existingData.courses.concat(
            liveCustomer.courses,
          );
        } else {
          // If email is only in liveCoursesCustomer, add new entry
          combinedData.set(liveCustomer._id, {
            email: liveCustomer._id,
            firstName: liveCustomer.firstName,
            lastName: "",
            city: "",
            phoneNumber: liveCustomer.phoneNumber,
            created: liveCustomer.created,
            isActive: null,
            source: "",
            enrollmentDate: "",
            sentEmail: "",
            courses: liveCustomer.courses,
          });
        }
      });

      const finalResult = Array.from(combinedData.values());
      const paginatedData = finalResult.slice(skip, skip + limit);

      // Step 4: Send Response
      res.json({
        success: true,
        total: finalResult.length,
        data: paginatedData,
      });
    } catch (err) {
      res.status(500).json({ error: err });
    }
  },

  getKundaliniParichayRefferalCode: async function (req, res) {
    try {
      let code = "swarayoga@prashantji";
      res.status(200).json({ data: code });
    } catch (ex) {
      res.status(500).json({ error: err });
    }
  },

  getAllStudent: async function (req, res) {
    // const student = await Student.find({isActive:true});
    // res.status(200).json({"data":student});
    let size = req.body.size || 10;
    let pageNo = req.body.pageNo || 1;
    const query = {};
    query.skip = Number(size * (pageNo - 1));
    query.limit = Number(size) || 0;
    const sort = { _id: -1 };
    if (req.body.firstName) {
      const totalStudent = await Student.count({
        isActive: true,
        firstName: { $regex: req.body.firstName, $options: "i" },
      });
      if (totalStudent > 0) {
        const student = await Student.find({
          isActive: true,
          firstName: { $regex: req.body.firstName, $options: "i" },
        })
          .sort(sort)
          .skip(query.skip)
          .limit(query.limit);
        res.status(200).json({ data: student, total: totalStudent });
      } else {
        res.status(200).json({ data: [], total: totalStudent });
      }
    } else {
      const totalStudent = await Student.count({ isActive: true });
      if (totalStudent > 0) {
        const student = await Student.find({ isActive: true })
          .sort(sort)
          .skip(query.skip)
          .limit(query.limit);
        res.status(200).json({ data: student, total: totalStudent });
      } else {
        res.status(200).json({ data: [], total: totalStudent });
      }
    }
  },

  getStudentById: async function (req, res) {
    try {
      const { id: stuId } = req.params;

      const student = await Student.findOne({ _id: stuId });

      if (!student) {
        return res.status(404).json({ msg: `No User with Id ${stuId}` });
      }
      res.status(200).json({ Data: student });
    } catch (err) {
      res.status(500).json({ msg: err });
    }
  },

  changeStudentPasswordById: async function (req, res) {
    try {
      const { studentId, newPassword, oldPassword } = req.body;

      let ModelType = Student;
      let student = await Student.findById({ _id: studentId });

      if (!student) {
        student = await WebinarRegisterUser.findById({ _id: studentId });
        ModelType = WebinarRegisterUser;
      }

      if (!student) {
        res.status(404).json({ status: "404", msg: `No User Found` });
        return;
      }
      if (student.password != oldPassword) {
        res
          .status(400)
          .json({ status: "400", msg: `Old password does not match` });
        return;
      }

      const samePasswordCheckStudent = await Student.findOne({
        email: student.email,
        password: newPassword,
      });

      const samePasswordCheckWebinar = await WebinarRegisterUser.findOne({
        email: student.email,
        password: newPassword,
      });

      if (samePasswordCheckStudent || samePasswordCheckWebinar) {
        return res.status(400).json({
          status: "400",
          msg: "You cannot use the same password again. Please choose a different password.",
        });
      }

      // update password
      student.password = newPassword;
      //update database
      await student.save();

      res
        .status(200)
        .json({ status: "200", msg: `Password Changed Successfully` });
    } catch (err) {
      res.status(500).json({ msg: err });
    }
  },

  deleteStudentById: async function (req, res) {
    try {
      const user = await Student.findOneAndUpdate(
        { _id: req.body._id },
        req.body,
      );
      res.status(200).json({ status: "ok", msg: `User Deleted Successfully` });
    } catch (err) {
      res.status(500).json({ msg: err });
    }
  },

  setAccessPran: async function (req, res) {
    try {
      const student = await Student.findOne({ _id: req.body.studentId });
      if (student.course) {
        if (student.course.length > 0) {
          coursebody = [...student.course, constant.COURSE.PRANA_ARAMBHA];
        } else {
          coursebody = [constant.COURSE.PRANA_ARAMBHA];
        }
      } else {
        coursebody = [constant.COURSE.PRANA_ARAMBHA];
      }
      let uniqueArray = coursebody.filter((value, index, self) => {
        return self.indexOf(value) === index;
      });

      let val = {};
      val.course = uniqueArray;
      const up = await Student.findOneAndUpdate(
        { _id: req.body.studentId },
        val,
      );
      sendRegistrationEmail(req.body.studentId);
      res.status(200).json({ status: "ok" });
    } catch (err) {
      res.status(404).json({ status: "error", msg: "Internal server" });
    }
  },

  setAccessFoundation: async function (req, res) {
    try {
      const student = await Student.findOne({ _id: req.body.studentId });
      if (student.course) {
        if (student.course.length > 0) {
          coursebody = [...student.course, "6a00b0e4f994cf05f7c07786"];
        } else {
          coursebody = ["6a00b0e4f994cf05f7c07786"];
        }
      } else {
        coursebody = ["6a00b0e4f994cf05f7c07786"];
      }
      let uniqueArray = coursebody.filter((value, index, self) => {
        return self.indexOf(value) === index;
      });

      let val = {};
      val.course = uniqueArray;
      const up = await Student.findOneAndUpdate(
        { _id: req.body.studentId },
        val,
      );
      sendRegistrationEmailV3(req.body.studentId);
      res.status(200).json({ status: "ok" });
    } catch (err) {
      res.status(404).json({ status: "error", msg: "Internal server" });
    }
  },

  setAccessBreath: async function (req, res) {
    try {
      const student = await Student.findOne({ _id: req.body.studentId });
      if (student.course) {
        if (student.course.length > 0) {
          coursebody = [...student.course, "6a00ae5a73d17e5a08d3f6ce"];
        } else {
          coursebody = ["6a00ae5a73d17e5a08d3f6ce"];
        }
      } else {
        coursebody = ["6a00ae5a73d17e5a08d3f6ce"];
      }
      let uniqueArray = coursebody.filter((value, index, self) => {
        return self.indexOf(value) === index;
      });

      let val = {};
      val.course = uniqueArray;
      const up = await Student.findOneAndUpdate(
        { _id: req.body.studentId },
        val,
      );
      sendRegistrationEmailV4(req.body.studentId);
      res.status(200).json({ status: "ok" });
    } catch (err) {
      res.status(404).json({ status: "error", msg: "Internal server" });
    }
  },
  pranaPageRegister: async function (req, res) {
    const checkUser = await Student.countDocuments({
      isActive: true,
      email: req.body.email,
    });
    const user = await Student.findOne({
      isActive: true,
      email: req.body.email,
    });
    let pass = Math.random().toString(36).slice(2);

    try {
      let bg = {
        firstName: req.body.name,
        email: req.body.email.toLowerCase(),
        phoneNumber: req.body.phoneNumber,
        source: "PranaArabha-Landing-page",
        city: req.body.city,
        isActive: true,
        password: pass,
      };
      const student = await Student.create(bg);
      //sendRegistrationEmailV2(student._id);
      res.status(200).json({ status: "ok", stuId: student._id });
      //}
    } catch (err) {
      res.status(404).json({ status: "error", msg: "Internal server" });
    }
  },
  getAllSwaraSadhanaData: async function (req, res) {
    try {
      const result = await studentService.getAllSwaraSadhanaData(req.body);
      res
        .status(200)
        .json({ data: result.studentList, total: result.totalData });
    } catch (err) {
      res.status(404).json({ status: "error", msg: err.message });
    }
  },

  getAllFreeWebinarData: async function (req, res) {
    try {
      const result = await studentService.getAllFreeWebinarData(req.body);
      res
        .status(200)
        .json({ data: result.studentList, total: result.totalData });
    } catch (err) {
      res.status(404).json({ status: "error", msg: err.message });
    }
  },
  getCourseVideosById: async function (req, res) {
    try {
      const result = await studentService.getCourseVideosById(req.body);
      res.status(200).json(result);
    } catch (err) {
      res.status(400).json({ err });
    }
  },
  getTabVideo: async function (req, res) {
    try {
      const result = await studentService.getTabVideo(req.body);
      res.status(200).json(result);
    } catch (err) {
      res.status(400).json({ err });
    }
  },
  getAllPranicPurificationStudent: async function (req, res) {
    try {
      const result = await studentService.getAllPranicPurificationStudent(
        req.body,
      );
      res
        .status(200)
        .json({ data: result.studentList, total: result.studentTotal });
    } catch (err) {
      res.status(404).json({ status: "error", msg: err.message });
    }
  },
  getAllPranicPurificationIIStudent: async function (req, res) {
    try {
      const result = await studentService.getAllPranicPurificationIIStudent(
        req.body,
      );
      res
        .status(200)
        .json({ data: result.studentList, total: result.studentTotal });
    } catch (err) {
      res.status(404).json({ status: "error", msg: err.message });
    }
  },
  get200ttcData: async function (req, res) {
    try {
      const result = await studentService.get200ttcData(req.body);
      res
        .status(200)
        .json({ data: result.studentList, total: result.studentTotal });
    } catch (err) {
      res.status(404).json({ status: "error", msg: err.message });
    }
  },
  sendMailToShivamJi: async function (req, res) {
    try {
      const result = await studentService.sendMailToShivamJi(req.body);
      res.status(200).json({ data: result });
    } catch (err) {
      res.status(404).json({ status: "error", msg: err.message });
    }
  },
  sendMailToPrashantJi: async function (req, res) {
    try {
      const result = await studentService.sendMailToPrashantJi(req.body);
      res.status(200).json({ data: result });
    } catch (err) {
      res.status(404).json({ status: "error", msg: err.message });
    }
  },
  getRishikeshData: async function (req, res) {
    try {
      const result = await studentService.getRishikeshData(req.body);
      // Match the response shape used by /get200ttcData
      res
        .status(200)
        .json({ data: result.studentList, total: result.studentTotal });
    } catch (err) {
      console.error("Error fetching Rishikesh data:", err);
      res.status(500).json({ status: "error", msg: err.message });
    }
  },
  getBaliData: async function (req, res) {
    try {
      const result = await studentService.getBaliData(req.body);
      // Match the response shape used by /get200ttcData
      res
        .status(200)
        .json({ data: result.studentList, total: result.studentTotal });
    } catch (err) {
      console.error("Error fetching Bali data:", err);
      res.status(500).json({ status: "error", msg: err.message });
    }
  },
  getMysoreTTCData: async function (req, res) {
    try {
      const result = await studentService.getMysoreTTCData(req.body);
      res
        .status(200)
        .json({ data: result.studentList, total: result.studentTotal });
    } catch (err) {
      console.error("Error fetching Mysore TTC data:", err);
      res.status(500).json({ status: "error", msg: err.message });
    }
  },
  removePranaArambhData: async function (req, res) {
    try {
      await studentService.removePranaArambhData(req.body.studentId);
      res.status(200).json({ msg: "Data removed successfully" });
    } catch (err) {
      console.error("Error removing prana arambh data:", err);
      res.status(500).json({ status: "error", msg: err.message });
    }
  },
  removeSwaraSadhanaData: async function (req, res) {
    try {
      await studentService.removeSwaraSadhanaData(req.body.studentId);
      res.status(200).json({ msg: "Data removed successfully" });
    } catch (err) {
      console.error("Error removing swara sadhana data:", err);
      res.status(500).json({ status: "error", msg: err.message });
    }
  },
  removeFreeWebinarData: async function (req, res) {
    // Opened from the email's Unsubscribe button. Deletes nothing itself: the page
    // POSTs to this same url, so link scanners that only fetch it remove nobody.
    if (req.method !== "POST") {
      return res.status(200).type("html").send(`<!doctype html>
<html>
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta name="robots" content="noindex" />
    <title>Unsubscribe | Yoga Vidya School</title>
  </head>
  <body style="margin: 0; padding: 60px 16px; background: #f7f4f1; font-family: Arial, sans-serif; color: #2c2c2c; text-align: center;">
    <div style="max-width: 480px; margin: 0 auto; padding: 40px 24px; background: #ffffff; border-top: 5px solid #f9751e; border-radius: 8px;">
      <p style="margin: 0 0 16px; color: #f9751e; font-weight: bold; letter-spacing: 2px;">YOGA VIDYA SCHOOL</p>
      <p id="msg" style="margin: 0; font-size: 18px; line-height: 1.6;">Unsubscribing...</p>
      <noscript>Please enable JavaScript, or write to info@yogavidyaschool.com to unsubscribe.</noscript>
    </div>
    <script>
      var msg = document.getElementById("msg");
      var id = new URLSearchParams(location.search).get("studentId") || "";
      var failed = "We could not unsubscribe you. Please open the link from your email again, or write to info@yogavidyaschool.com.";
      if (!/^[a-fA-F0-9]{24}$/.test(id)) {
        msg.textContent = failed;
      } else {
        fetch(location.pathname, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ studentId: id }),
        })
          .then(function (r) {
            msg.textContent = r.ok ? "You have been unsubscribed. You will no longer receive our free webinar emails." : failed;
          })
          .catch(function () {
            msg.textContent = failed;
          });
      }
    </script>
  </body>
</html>`);
    }
    try {
      await studentService.removeFreeWebinarData(req.body.studentId);
      res.status(200).json({ msg: "Data removed successfully" });
    } catch (err) {
      console.error("Error removing free webinar data:", err);
      res.status(500).json({ status: "error", msg: err.message });
    }
  },
  removePranicPurificationData: async function (req, res) {
    try {
      await studentService.removePranicPurificationData(req.body.studentId);
      res.status(200).json({ msg: "Data removed successfully" });
    } catch (err) {
      console.error("Error removing pranic purification data:", err);
      res.status(500).json({ status: "error", msg: err.message });
    }
  },
  removePranicPurificationIIData: async function (req, res) {
    try {
      await studentService.removePranicPurificationIIData(req.body.studentId);
      res.status(200).json({ msg: "Data removed successfully" });
    } catch (err) {
      console.error("Error removing pranic purification II data:", err);
      res.status(500).json({ status: "error", msg: err.message });
    }
  },
  remove200TTCData: async function (req, res) {
    try {
      await studentService.remove200TTCData(req.body.studentId);
      res.status(200).json({ msg: "Data removed successfully" });
    } catch (err) {
      console.error("Error removing 200TTC data:", err);
      res.status(500).json({ status: "error", msg: err.message });
    }
  },
  removeOnlineLiveClassData: async function (req, res) {
    try {
      await studentService.removeOnlineLiveClassData(req.body.studentId);
      res.status(200).json({ msg: "Data removed successfully" });
    } catch (err) {
      console.error("Error removing online live class data:", err);
      res.status(500).json({ status: "error", msg: err.message });
    }
  },
  removeRishikeshData: async function (req, res) {
    try {
      await studentService.removeRishikeshData(req.body.studentId);
      res.status(200).json({ msg: "Data removed successfully" });
    } catch (err) {
      console.error("Error removing Rishikesh data:", err);
      res.status(500).json({ status: "error", msg: err.message });
    }
  },
  removeBaliData: async function (req, res) {
    try {
      await studentService.removeBaliData(req.body.studentId);
      res.status(200).json({ msg: "Data removed successfully" });
    } catch (err) {
      console.error("Error removing Bali data:", err);
      res.status(500).json({ status: "error", msg: err.message });
    }
  },
  removeMysoreTTCData: async function (req, res) {
    try {
      await studentService.removeMysoreTTCData(req.body.studentId);
      res.status(200).json({ msg: "Data removed successfully" });
    } catch (err) {
      console.error("Error removing Mysore TTC data:", err);
      res.status(500).json({ status: "error", msg: err.message });
    }
  },
  removeSubscribeData: async function (req, res) {
    // Opened from the email's Unsubscribe button. Deletes nothing itself: the page
    // POSTs to this same url, so link scanners that only fetch it remove nobody.
    if (req.method !== "POST") {
      return res.status(200).type("html").send(`<!doctype html>
<html>
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta name="robots" content="noindex" />
    <title>Unsubscribe | Yoga Vidya School</title>
  </head>
  <body style="margin: 0; padding: 60px 16px; background: #f7f4f1; font-family: Arial, sans-serif; color: #2c2c2c; text-align: center;">
    <div style="max-width: 480px; margin: 0 auto; padding: 40px 24px; background: #ffffff; border-top: 5px solid #f9751e; border-radius: 8px;">
      <p style="margin: 0 0 16px; color: #f9751e; font-weight: bold; letter-spacing: 2px;">YOGA VIDYA SCHOOL</p>
      <p id="msg" style="margin: 0; font-size: 18px; line-height: 1.6;">Unsubscribing...</p>
      <noscript>Please enable JavaScript, or write to info@yogavidyaschool.com to unsubscribe.</noscript>
    </div>
    <script>
      var msg = document.getElementById("msg");
      var id = new URLSearchParams(location.search).get("studentId") || "";
      var failed = "We could not unsubscribe you. Please open the link from your email again, or write to info@yogavidyaschool.com.";
      if (!/^[a-fA-F0-9]{24}$/.test(id)) {
        msg.textContent = failed;
      } else {
        fetch(location.pathname, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ studentId: id }),
        })
          .then(function (r) {
            msg.textContent = r.ok ? "You have been unsubscribed. You will no longer receive our newsletter emails." : failed;
          })
          .catch(function () {
            msg.textContent = failed;
          });
      }
    </script>
  </body>
</html>`);
    }
    try {
      await studentService.removeSubscribeData(req.body.studentId);
      res.status(200).json({ msg: "Data removed successfully" });
    } catch (err) {
      console.error("Error removing Subscribe data:", err);
      res.status(500).json({ status: "error", msg: err.message });
    }
  },
  getPranayamaCertificationData: async function (req, res) {
    try {
      const result = await studentService.getPranayamaCertificationData(
        req.body,
      );
      res
        .status(200)
        .json({ data: result.studentList, total: result.studentTotal });
    } catch (err) {
      res.status(404).json({ status: "error", msg: err.message });
    }
  },
  getRetreatData: async function (req, res) {
    try {
      const result = await studentService.getRetreatData(req.body);
      res
        .status(200)
        .json({ data: result.studentList, total: result.studentTotal });
    } catch (err) {
      res.status(404).json({ status: "error", msg: err.message });
    }
  },
  removeRetreatData: async function (req, res) {
    try {
      await studentService.removeRetreatData(req.body.studentId);
      res.status(200).json({ msg: "Data removed successfully" });
    } catch (err) {
      console.error("Error removing Subscribe data:", err);
      res.status(500).json({ status: "error", msg: err.message });
    }
  },
  getAllBookedSlotPg: async function (req, res) {
    try {
      let data = await studentService.getAllBookedSlotPg(req.body.studentId);
      res.status(200).json(data);
    } catch (err) {
      console.error("Error removing Subscribe data:", err);
      res.status(500).json({ status: "error", msg: err.message });
    }
  },
  getPgData: async function (req, res) {
    try {
      const result = await studentService.getPgData(req.body);
      res
        .status(200)
        .json({ data: result.studentList, total: result.studentTotal });
    } catch (err) {
      res.status(404).json({ status: "error", msg: err.message });
    }
  },
  removePgData: async function (req, res) {
    try {
      await studentService.removePgData(req.body.studentId);
      res.status(200).json({ msg: "Data removed successfully" });
    } catch (err) {
      console.error("Error removing Subscribe data:", err);
      res.status(500).json({ status: "error", msg: err.message });
    }
  },
};
let sendRegistrationEmail = async function (id) {
  const student = await Student.findOne({ _id: id });
  let course = await courseModel.findOne({
    _id: constant.COURSE.PRANA_ARAMBHA,
  });
  let mailOptions;
  const filePath = path.join(__dirname, "/emailTemplate/prana.html");
  const source = fs.readFileSync(filePath, "utf-8").toString();
  const template = handlebars.compile(source);
  const replacements = {
    name: student.firstName,
    password: student.password,
    email: student.email,
    courseTitle: course.coursetitle,
  };
  const htmlToSend = template(replacements);
  mailOptions = {
    from: "Yoga Vidya School info@yogavidyaschool.com",
    // to: "ayushr418@gmail.com",
    to: student.email,
    subject: `${course.coursetitle}`,
    // text: body,
    replyTo: "Info@yogavidyaschool.com",
    html: htmlToSend,
  };

  transporter.sendMail(mailOptions, async (err, result) => {
    if (err) {
      // res.status(400).json('Opps error occured')
    } else {
      // const blog = await feedbackModel.create(req.body);
      //res.status(200).json({'status':"ok","msg":"Feedback has been sent!"});
    }
  });
};

let sendRegistrationEmailV3 = async function (id) {
  const student = await Student.findOne({ _id: id });
  let course = await courseModel.findOne({ _id: "6a00b0e4f994cf05f7c07786" });
  let mailOptions;
  const filePath = path.join(__dirname, "/emailTemplate/prana.html");
  const source = fs.readFileSync(filePath, "utf-8").toString();
  const template = handlebars.compile(source);
  const replacements = {
    name: student.firstName,
    password: student.password,
    email: student.email,
    courseTitle: course.coursetitle,
  };
  const htmlToSend = template(replacements);

  mailOptions = {
    from: "Yoga Vidya School info@yogavidyaschool.com",
    // to: "ayushr418@gmail.com",
    to: student.email,
    subject: `${course.coursetitle}`,
    // text: body,
    replyTo: "Info@yogavidyaschool.com",
    html: htmlToSend,
  };

  transporter.sendMail(mailOptions, async (err, result) => {
    if (err) {
      // res.status(400).json('Opps error occured')
    } else {
      // const blog = await feedbackModel.create(req.body);
      //res.status(200).json({'status':"ok","msg":"Feedback has been sent!"});
    }
  });
};

let sendRegistrationEmailV4 = async function (id) {
  const student = await Student.findOne({ _id: id });
  let course = await courseModel.findOne({ _id: "6a00ae5a73d17e5a08d3f6ce" });
  // const student = await Student.findOne({_id:id});
  //    console.log(student.courseId,'----------------------------',course);
  // let courseTitleArray = []
  // for(let data of course){
  //     courseTitleArray.push(data.coursetitle);
  // }
  // let courseTitle = courseTitleArray.join();
  // return
  let mailOptions;

  // let student = await studentModel.findOne({_id:req.body.studentId});
  const filePath = path.join(__dirname, "/emailTemplate/prana.html");
  const source = fs.readFileSync(filePath, "utf-8").toString();
  const template = handlebars.compile(source);
  const replacements = {
    name: student.firstName,
    password: student.password,
    email: student.email,
    courseTitle: course.coursetitle,
    // "question3":req.body.question3,
  };
  const htmlToSend = template(replacements);

  mailOptions = {
    from: "Yoga Vidya School info@yogavidyaschool.com",
    // to: "ayushr418@gmail.com",
    to: student.email,
    subject: `${course.coursetitle}`,
    // text: body,
    replyTo: "Info@yogavidyaschool.com",
    html: htmlToSend,
  };

  transporter.sendMail(mailOptions, async (err, result) => {
    if (err) {
      // res.status(400).json('Opps error occured')
    } else {
      // const blog = await feedbackModel.create(req.body);
      //res.status(200).json({'status':"ok","msg":"Feedback has been sent!"});
    }
  });
};

let sendRegistrationEmailV5 = async function (id) {
  const student = await Student.findOne({ _id: id });
  let course = await courseModel.findOne({ _id: "6a00ae5a73d17e5a08d3f6ce" });
  // const student = await Student.findOne({_id:id});
  //    console.log(student.courseId,'----------------------------',course);
  // let courseTitleArray = []
  // for(let data of course){
  //     courseTitleArray.push(data.coursetitle);
  // }
  // let courseTitle = courseTitleArray.join();
  // return
  let mailOptions;

  // let student = await studentModel.findOne({_id:req.body.studentId});
  const filePath = path.join(__dirname, "/emailTemplate/prana.html");
  const source = fs.readFileSync(filePath, "utf-8").toString();
  const template = handlebars.compile(source);
  const replacements = {
    name: student.firstName,
    password: student.password,
    email: student.email,
    courseTitle: course.coursetitle,
    // "question3":req.body.question3,
  };
  const htmlToSend = template(replacements);

  mailOptions = {
    from: "Yoga Vidya School info@yogavidyaschool.com",
    // to: "ayushr418@gmail.com",
    to: student.email,
    subject: `${course.coursetitle}`,
    // text: body,
    replyTo: "Info@yogavidyaschool.com",
    html: htmlToSend,
  };

  transporter.sendMail(mailOptions, async (err, result) => {
    if (err) {
      // res.status(400).json('Opps error occured')
    } else {
      // const blog = await feedbackModel.create(req.body);
      // res.status(200).json({'status':"ok","msg":"Feedback has been sent!"});
      // return "sent";
    }
  });
};

let sendRegistrationEmailV2 = async function (id) {
  const student = await Student.findOne({ _id: id });
  let mailOptions;

  // let student = await studentModel.findOne({_id:req.body.studentId});
  const filePath = path.join(__dirname, "/emailTemplate/signupV2.html");
  const source = fs.readFileSync(filePath, "utf-8").toString();
  const template = handlebars.compile(source);
  const replacements = {
    name: student.firstName,
    password: student.password,
    email: student.email,
  };
  const htmlToSend = template(replacements);

  mailOptions = {
    from: "Yoga Vidya School info@yogavidyaschool.com",
    to: student.email,
    subject: `Registration Mail`,
    // text: body,
    replyTo: "Info@yogavidyaschool.com",
    html: htmlToSend,
  };

  transporter.sendMail(mailOptions, async (err, result) => {
    if (err) {
      // res.status(400).json('Opps error occured')
    } else {
      // const blog = await feedbackModel.create(req.body);
      //res.status(200).json({'status':"ok","msg":"Feedback has been sent!"});
    }
  });
};

//helpers

function mergeArrays(results, result, students) {
  const uniqueMap = new Map();

  function addToMap(array) {
    for (const item of array) {
      const id = item.studentDetails?._id || item._id; // Handle nested structure
      if (!uniqueMap.has(id)) {
        uniqueMap.set(id, item);
      }
    }
  }

  // Priority order: results → result → students
  addToMap(results);
  addToMap(result);
  addToMap(students);

  return Array.from(uniqueMap.values());
}
