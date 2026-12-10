'use strict';

// Official IDCardOCR: FRONT has Name/IdNum; BACK has Authority/ValidDate.
// https://cloud.tencent.com/document/api/866/33524
// Official Node SDK uses { ocr }.v20181119.Client and IDCardOCR(params).
// https://github.com/TencentCloud/tencentcloud-sdk-nodejs/blob/master/README.md
function createOcrAdapter({ env = {}, loadSdk = () => require('tencentcloud-sdk-nodejs-ocr') } = {}) {
  const enabled = env.FAMILY_OCR_ENABLED === 'true';
  return {
    configured: enabled && !!(env.TENCENTCLOUD_SECRETID && env.TENCENTCLOUD_SECRETKEY && env.TENCENTCLOUD_SESSIONTOKEN),
    async recognize(front, back) {
      if (!this.configured) throw new Error('OCR_UNCONFIGURED');
      // Credentials stay in this invocation's memory. No long-lived key fallback.
      const { ocr } = loadSdk();
      const client = new ocr.v20181119.Client({ credential: {
        secretId: env.TENCENTCLOUD_SECRETID, secretKey: env.TENCENTCLOUD_SECRETKEY,
        token: env.TENCENTCLOUD_SESSIONTOKEN,
      }, region: 'ap-guangzhou', profile: { signMethod: 'TC3-HMAC-SHA256',
        httpProfile: { protocol: 'https://', endpoint: 'ocr.tencentcloudapi.com', reqTimeout: 8 } } });
      const Config = JSON.stringify({ Quality: true, CopyWarn: true, BorderCheckWarn: true,
        ReshootWarn: true, DetectPsWarn: true, TempIdWarn: true, InvalidDateWarn: true });
      const first = await client.IDCardOCR({ ImageBase64: front.toString('base64'), CardSide: 'FRONT',
        Config, EnableRecognitionRectify: false });
      const second = await client.IDCardOCR({ ImageBase64: back.toString('base64'), CardSide: 'BACK',
        Config, EnableRecognitionRectify: false });
      return { front: first, back: second };
    },
  };
}

module.exports = { createOcrAdapter };
