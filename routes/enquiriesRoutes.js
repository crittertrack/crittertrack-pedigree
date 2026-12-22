const express = require('express');
const router = express.Router();
const { sendEnquiryNotification } = require('../utils/emailService');

// POST /api/enquiries — public animal enquiry form, sends email to owner
router.post('/', async (req, res) => {
  try {
    const {
      name, email, phone, message, contactPreference, enquiryPurpose,
      enclosureType, existingMiceCount, animalId,
      adoptionProcess, introducingMice, keepingCare, adoptionPolicies, notConfirmedReservation,
    } = req.body;

    // Validate required fields
    if (!name || !name.trim() || !email || !email.trim() || !contactPreference || !enquiryPurpose) {
      return res.status(400).json({ message: 'Please fill in all required fields.' });
    }

    // Validate mandatory policy acknowledgements (sent at top level by frontend)
    if (!keepingCare || !adoptionPolicies || !notConfirmedReservation) {
      return res.status(400).json({ message: 'Please agree to all policy acknowledgements.' });
    }

    // Send email notification to owner
    await sendEnquiryNotification({
      name: name.trim(),
      email: email.trim(),
      phone: phone ? phone.trim() : '',
      message: message ? message.trim() : '',
      contactPreference,
      enquiryPurpose,
      enclosureType: enclosureType ? enclosureType.trim() : '',
      existingMiceCount: existingMiceCount ? existingMiceCount.toString() : '',
      animalId: animalId ? animalId.trim() : null,
      policyAgreements: {
        adoptionProcess: !!adoptionProcess,
        introducingMice: !!introducingMice,
        keepingCare: !!keepingCare,
        adoptionPolicies: !!adoptionPolicies,
        notConfirmedReservation: !!notConfirmedReservation,
      },
    });

    res.status(200).json({ message: 'Enquiry sent successfully.' });
  } catch (err) {
    console.error('[ENQUIRIES] Error processing enquiry:', err);
    res.status(500).json({ message: 'Failed to send enquiry. Please try again later.' });
  }
});

module.exports = router;