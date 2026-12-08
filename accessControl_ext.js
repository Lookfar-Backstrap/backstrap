class AccessControlExtension {
  constructor(ac){
    this.accessControl = ac;
    this.utilities = ac.utilities;
    this.settings = ac.settings;
  }

  async jwtData(user) {
    return new Promise(async (resolve, reject) => {
      var tokenData = {id: user.id, roles: user.roles}

      resolve(tokenData);
    });
  }

}

module.exports = AccessControlExtension;