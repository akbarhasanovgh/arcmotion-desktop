const crypto = require('crypto');

function randomId() {
  return crypto.randomBytes(12).toString('hex');
}

function generateLicenseKey() {
  const part = () => crypto.randomBytes(3).toString('hex').toUpperCase();
  return `ML-${part()}-${part()}-${part()}`;
}

module.exports = { randomId, generateLicenseKey };
