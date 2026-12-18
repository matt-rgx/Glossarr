'use strict';

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

function ensureCertificates(certDir, proxyHostname) {
  if (!certDir) return;

  const caKey = path.join(certDir, 'ca.key');
  const caCrt = path.join(certDir, 'ca.crt');
  const srvKey = path.join(certDir, 'server.key');
  const srvCrt = path.join(certDir, 'server.crt');
  const csrTmp = path.join(certDir, 'server.csr');
  const sanTmp = path.join(certDir, 'san.cnf');

  if (!fs.existsSync(srvCrt) || !fs.existsSync(srvKey)) {
    console.log('TLS certificates not found — generating...');
    fs.mkdirSync(certDir, { recursive: true });
    const certificateNames = ['skyhook.sonarr.tv'];
    if (proxyHostname && !certificateNames.includes(proxyHostname)) {
      certificateNames.push(proxyHostname);
    }
    const certificateSubject = proxyHostname || 'skyhook.sonarr.tv';
    fs.writeFileSync(sanTmp, `subjectAltName=${certificateNames.map(name => `DNS:${name}`).join(',')}`);
    try {
      execSync(`openssl genrsa -out "${caKey}" 4096 2>/dev/null`);
      execSync(`openssl req -new -x509 -days 3650 -key "${caKey}" -out "${caCrt}" -subj "/CN=Glossarr CA"`);
      execSync(`openssl genrsa -out "${srvKey}" 2048 2>/dev/null`);
      execSync(`openssl req -new -key "${srvKey}" -out "${csrTmp}" -subj "/CN=${certificateSubject}"`);
      execSync(`openssl x509 -req -days 3650 -in "${csrTmp}" -CA "${caCrt}" -CAkey "${caKey}" -CAcreateserial -out "${srvCrt}" -extfile "${sanTmp}"`);
      console.log(`TLS certificates generated in ${certDir}`);
      console.log('  → ca.crt: mount this into Sonarr to trust Glossarr');
    } finally {
      for (const file of [csrTmp, sanTmp, path.join(certDir, 'ca.srl')]) {
        fs.rmSync(file, { force: true });
      }
    }
  }
}

module.exports = { ensureCertificates };
