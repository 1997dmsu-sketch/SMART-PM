// Defer the verified 0.2.8 reference until the listing is rechecked.
function source() {
  return require('../assets/qsy-panorama');
}

function canShow(house, id) {
  return Boolean(house && typeof id === 'string' && id && id !== 'public'
    && house._id === id && house.id === id && house.community === '栖山苑'
    && [8, '8', '8层', '8楼'].includes(house.floor)
    && ['在租', '空房'].includes(house.status) && house.availableForRent === true
    && [undefined, true].includes(house.listingPublished)
    && [undefined, false].includes(house.isPublic)
    && [undefined, false].includes(house.isTestPreset));
}

module.exports = { source, canShow };
