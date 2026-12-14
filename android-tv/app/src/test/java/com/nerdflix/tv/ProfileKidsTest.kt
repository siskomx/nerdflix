package com.nerdflix.tv

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ProfileKidsTest {
    @Test fun olderServerAdminProfileIsAdult() = assertEquals(false, Me(profile = 1).withKnownKids().profileKids)

    @Test fun olderServerOtherProfilesStayUnknown() = assertNull(Me(profile = 2).withKnownKids().profileKids)

    @Test fun serverFlagWins() = assertEquals(true, Me(profile = 1, profileKids = true).withKnownKids().profileKids)
}
