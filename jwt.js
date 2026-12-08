const jwt = require('jsonwebtoken');
const jwks = require('jwks-rsa');
const crypto = require('crypto');

const REFRESH_TOKEN_USE = 'refresh';
// CLAIMS MANAGED BY jsonwebtoken OR BY THIS MODULE WHICH SHOULD NOT BE
// COPIED FROM A REFRESH TOKEN INTO A NEW ACCESS TOKEN
const MANAGED_CLAIMS = ['iat', 'exp', 'nbf', 'jti', 'iss', 'aud', 'token_use'];

// DETERMINE A SIGNING ALGORITHM FROM THE KEY MATERIAL IF ONE WASN'T SPECIFIED.
// PEM/KEY-OBJECT KEYS USE RS256, SHARED SECRETS USE HS256
function resolveAlgorithm(key, explicitAlgorithm) {
  if(explicitAlgorithm) return explicitAlgorithm;
  if(typeof(key) === 'string' &&
      (key.indexOf('PRIVATE KEY') !== -1 || key.indexOf('PUBLIC KEY') !== -1 || key.indexOf('CERTIFICATE') !== -1)) {
    return 'RS256';
  }
  if(key != null && typeof(key) === 'object') return 'RS256';
  return 'HS256';
}

function signToken(payload, signingKey, signOptions, errCode, funcName) {
  return new Promise((resolve, reject) => {
    if(payload == null || typeof(payload) !== 'object' || Array.isArray(payload)) {
      let errorObj = new ErrorObj(400,
                                  errCode,
                                  __filename,
                                  funcName,
                                  'invalid payload',
                                  'Token payload must be an object',
                                  null);
      reject(errorObj);
      return;
    }
    if(signingKey == null) {
      let errorObj = new ErrorObj(500,
                                  errCode,
                                  __filename,
                                  funcName,
                                  'no signing key provided',
                                  'There was a problem creating credentials',
                                  null);
      reject(errorObj);
      return;
    }

    jwt.sign(payload, signingKey, signOptions, (err, token) => {
      if(!err) {
        resolve(token);
      }
      else {
        let errorObj = new ErrorObj(500,
                                    errCode,
                                    __filename,
                                    funcName,
                                    'error signing token',
                                    'There was a problem creating credentials',
                                    err);
        reject(errorObj);
      }
    });
  });
}

function buildSignOptions(signingKey, options, defaultExpiresIn) {
  let signOptions = {
    algorithm: resolveAlgorithm(signingKey, options.algorithm),
    expiresIn: options.expiresIn || defaultExpiresIn
  };
  ['issuer', 'audience', 'subject', 'notBefore', 'keyid', 'jwtid'].forEach((opt) => {
    if(options[opt] != null) signOptions[opt] = options[opt];
  });
  return signOptions;
}

module.exports = {
  // VERIFY AN AUTH TOKEN.
  // key -- RSA PUBLIC KEY/CERTIFICATE (PEM) FOR RS256 OR HMAC SECRET FOR HS256
  //        (ALGORITHM IS AUTO-DETECTED FROM THE KEY MATERIAL)
  // options -- OPTIONAL: algorithm OR algorithms, issuer, audience
  verifyToken: (tkn, key, options = {}) => {
    return new Promise((resolve, reject) => {
      let verifyOptions = {
        algorithms: options.algorithms || [resolveAlgorithm(key, options.algorithm)]
      };
      if(options.issuer != null) verifyOptions.issuer = options.issuer;
      if(options.audience != null) verifyOptions.audience = options.audience;

      jwt.verify(tkn, key, verifyOptions, (err, decoded) => {
        if(!err) {
          resolve(decoded);
        }
        else {
          let errorObj = new ErrorObj(500,
                                      'jwt0001',
                                      __filename,
                                      'verifyToken',
                                      'error verifying token',
                                      'There was a problem verifying user\'s identity',
                                      err);
          reject(err);
        }
      })
    });
  },
  getKey: (url, kid) => {
    return new Promise((resolve, reject) => {
      var client = jwks({
        jwksUri: url
      });
  
      client.getSigningKey(kid, function(err, key) {
        if(!err) {
          var signingKey = key.publicKey || key.rsaPublicKey;
          resolve(signingKey);
        }
        else {
          let errorObj = new ErrorObj(500,
                                      'jwt0002',
                                      __filename,
                                      'getKey',
                                      'problem obtaining signing key for auth',
                                      'There was a problem verifying user\'s identity',
                                      err);
          reject(errorObj);
        }
      });
    });
  },
  // CREATE AN AUTH (ACCESS) TOKEN FROM USER-DEFINED CLAIMS.
  // payload -- OBJECT OF CUSTOM CLAIMS TO EMBED IN THE TOKEN
  // signingKey -- RSA PRIVATE KEY (PEM) OR HMAC SECRET
  // options -- OPTIONAL: algorithm, expiresIn (DEFAULT '1h'), issuer, audience, subject, notBefore, keyid, jwtid
  createToken: (payload, signingKey, options = {}) => {
    let signOptions = buildSignOptions(signingKey, options, '1h');
    return signToken(payload, signingKey, signOptions, 'jwt0003', 'createToken');
  },
  // CREATE A LONG-LIVED REFRESH TOKEN.  INCLUDES A token_use CLAIM MARKING IT
  // AS A REFRESH TOKEN AND A jti CLAIM SO IT CAN BE PERSISTED/REVOKED.
  // RESOLVES {token, jti}
  createRefreshToken: (payload, signingKey, options = {}) => {
    return new Promise((resolve, reject) => {
      if(payload == null) payload = {};
      let jti = options.jwtid || crypto.randomUUID();
      let refreshPayload = Object.assign({}, payload, {token_use: REFRESH_TOKEN_USE});
      let signOptions = buildSignOptions(signingKey, options, '7d');
      signOptions.jwtid = jti;

      signToken(refreshPayload, signingKey, signOptions, 'jwt0004', 'createRefreshToken')
      .then((token) => {
        resolve({token: token, jti: jti});
      })
      .catch((err) => {
        reject(err.AddToError(__filename, 'createRefreshToken'));
      });
    });
  },
  // CREATE AN ACCESS/REFRESH TOKEN PAIR FROM THE SAME SET OF USER-DEFINED CLAIMS.
  // RESOLVES {access_token, refresh_token, jti}
  createTokenPair: function(payload, signingKey, options = {}) {
    return new Promise((resolve, reject) => {
      let accessOptions = Object.assign({}, options, {expiresIn: options.accessExpiresIn || options.expiresIn || '1h'});
      let refreshOptions = Object.assign({}, options, {expiresIn: options.refreshExpiresIn || '7d'});

      Promise.all([
        this.createToken(payload, signingKey, accessOptions),
        this.createRefreshToken(payload, signingKey, refreshOptions)
      ])
      .then(([accessToken, refreshRes]) => {
        resolve({access_token: accessToken, refresh_token: refreshRes.token, jti: refreshRes.jti});
      })
      .catch((err) => {
        reject(err.AddToError(__filename, 'createTokenPair'));
      });
    });
  },
  // VERIFY A REFRESH TOKEN AND CONFIRM IT WAS ISSUED AS A REFRESH TOKEN.
  // verifyKey -- RSA PUBLIC KEY (PEM) OR HMAC SECRET USED TO SIGN THE TOKEN
  // RESOLVES THE DECODED CLAIMS
  verifyRefreshToken: (tkn, verifyKey, options = {}) => {
    return new Promise((resolve, reject) => {
      let verifyOptions = {
        algorithms: options.algorithms || [resolveAlgorithm(verifyKey, options.algorithm)]
      };
      if(options.issuer != null) verifyOptions.issuer = options.issuer;
      if(options.audience != null) verifyOptions.audience = options.audience;

      jwt.verify(tkn, verifyKey, verifyOptions, (err, decoded) => {
        if(err) {
          let errorObj = new ErrorObj(401,
                                      'jwt0005',
                                      __filename,
                                      'verifyRefreshToken',
                                      'error verifying refresh token',
                                      'Invalid or expired refresh token',
                                      err);
          reject(errorObj);
        }
        else if(decoded.token_use !== REFRESH_TOKEN_USE) {
          let errorObj = new ErrorObj(401,
                                      'jwt0006',
                                      __filename,
                                      'verifyRefreshToken',
                                      'token is not a refresh token',
                                      'Invalid refresh token',
                                      null);
          reject(errorObj);
        }
        else {
          resolve(decoded);
        }
      });
    });
  },
  // USE A REFRESH TOKEN TO ISSUE A NEW ACCESS TOKEN.  THE NEW TOKEN CARRIES THE
  // CUSTOM CLAIMS FROM THE REFRESH TOKEN (MANAGED CLAIMS ARE STRIPPED AND REGENERATED).
  // verifyKey -- KEY USED TO VERIFY THE REFRESH TOKEN
  // signingKey -- KEY USED TO SIGN THE NEW ACCESS TOKEN (OMIT TO REUSE verifyKey -- HMAC)
  // RESOLVES {access_token, claims} WHERE claims ARE THE DECODED REFRESH TOKEN CLAIMS
  refreshAccessToken: function(refreshToken, verifyKey, signingKey, options = {}) {
    return new Promise((resolve, reject) => {
      if(signingKey == null) signingKey = verifyKey;

      this.verifyRefreshToken(refreshToken, verifyKey, options)
      .then((decoded) => {
        let payload = {};
        Object.keys(decoded).forEach((claim) => {
          if(!MANAGED_CLAIMS.includes(claim)) payload[claim] = decoded[claim];
        });
        let accessOptions = Object.assign({}, options, {expiresIn: options.accessExpiresIn || options.expiresIn || '1h'});
        return this.createToken(payload, signingKey, accessOptions)
        .then((accessToken) => {
          resolve({access_token: accessToken, claims: decoded});
        });
      })
      .catch((err) => {
        reject(err.AddToError(__filename, 'refreshAccessToken'));
      });
    });
  }
};