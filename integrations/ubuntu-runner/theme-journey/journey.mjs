// Appended to the reviewed browser driver. Reuse its login and browser confinement.
async function generation(resumeApplied=false) {
    const login=parseLogin(await readStdin(LOGIN_STDIN_MAX));
    const browser=await launch();
    const steps=[];
    let stage='login',context,page;
    const capture=async label=>{
        await page.screenshot({path:join(ARTIFACTS,label+'.png')});
        steps.push(label);
    };
    const post=async (label,match,click)=>{
        stage=label;
        const [r]=await Promise.all([page.waitForResponse(r=>r.request().method()==='POST' &&
            new URL(r.url()).origin===login.managerOrigin && match(new URL(r.url()).pathname),{timeout:120000}),click()]);
        steps.push([label,r.status()]);
        if(!r.ok() || await r.finished() || (label==='save' && !r.request().postData()?.includes('Our creative writing workshops'))) throw Error(label);
        return r;
    };
    try {
        await mkdir(ARTIFACTS,{recursive:true});
        const auth=await confinedContext(browser,contextOptions('en',1280));
        const tab=await auth.newPage();
        await tab.goto(login.managerOrigin+'/cp/manager/login');
        await tab.fill('input[name="login"]',login.email);
        await tab.fill('input[type="password"]',login.password);
        await tab.click('button[type="submit"]');
        await tab.waitForURL(u=>u.origin===login.managerOrigin && !/\/login\/?$/.test(u.pathname));
        const storageState=await auth.storageState();
        await auth.close();
        stage='editor';
        context=await confinedContext(browser,{...contextOptions('en',1280),storageState,
            serviceWorkers:'block',recordVideo:{dir:ARTIFACTS,size:VIDEO_SIZE}});
        page=await context.newPage();
        page.setDefaultTimeout(30000);
        await page.goto(login.managerOrigin+'/cp/theme-builder?page_key=home&lang=en',{waitUntil:'domcontentloaded'});
        if(!resumeApplied) {
            const composer=page.getByRole('textbox',{name:COMPOSER_NAME.en,exact:true});
            if(!await composer.waitFor({timeout:12000}).then(()=>true,()=>false)){
                if(await page.getByRole('textbox',{name:COMPOSER_NAME.ar,exact:true}).isVisible())
                    await page.getByRole('button',{name:/Switch interface language|تبديل لغة الواجهة/}).first().click();
                else await page.getByRole('button',{name:'ASER',exact:true}).first().click();
            }
            await composer.fill('Replace my entire homepage with a complete creative writing academy landing page with a hero, a feature grid and FAQ. Use the title Creative Writing Academy.');
            await capture('01-prompt');
            await post('generation',p=>p===AI_ERROR_PATH,()=>page.getByRole('button',{name:SEND_NAME.en,exact:true}).first().click());
            stage='proposal';
            const approve=page.getByRole('button',{name:/Approve Batch|تطبيق التغييرات/i}).first();
            await approve.waitFor({timeout:90000});
            await capture('02-proposal');
            await post('apply',p=>p.includes('/operation-previews/')&&p.endsWith('/apply'),()=>approve.click());
        }
        stage='canvas';
        const generated=page.getByText('Writing course questions',{exact:true}).first();
        await generated.waitFor();
        const marker='Our creative writing workshops';
        const saved=page.getByText(marker,{exact:true}).first();
        if(!await saved.isVisible()){
            const workshops=page.getByText('A writing workshop for every level',{exact:true}).first();
            await workshops.waitFor();
            await workshops.scrollIntoViewIfNeeded();
            await capture('03-applied');
            stage='inline-edit';
            await workshops.click();
            const editable=page.locator('.theme-builder-inline-edit[contenteditable=true]')
                .filter({hasText:'A writing workshop for every level'}).first();
            const mutation=page.waitForResponse(r=>r.request().method()==='POST' &&
                new URL(r.url()).origin===login.managerOrigin &&
                /\/operation-previews\/[^/]+\/apply$/.test(new URL(r.url()).pathname),{timeout:45000});
            const [applied,preview]=await Promise.all([mutation,
                post('save',p=>p==='/api/v1/theme/builder/operation-previews',async()=>{
                    await editable.fill(marker);
                    await page.keyboard.press('Tab');
                })]);
            const data=await preview.json();
            const token=data.data?.preview_id ?? data.preview_id ?? data.data?.data?.preview_id;
            if(!token || !new URL(applied.url()).pathname.endsWith('/'+encodeURIComponent(token)+'/apply') ||
                !applied.ok() || await applied.finished()) throw Error();
            steps.push(['edit-applied',applied.status()]);
        } else {
            steps.push('existing-saved-marker');
        }
        stage='reload';
        await page.reload({waitUntil:'domcontentloaded'});
        await page.getByText(marker,{exact:true}).first().waitFor();
        await capture('04-reloaded');
        stage='publish-confirm';
        await page.getByTestId('tb-publish-button').getByRole('button').first().click();
        const published=await post('publish',p=>p.endsWith('/storefront/activation/publish'),()=>
            page.getByTestId('tb-publish-confirm').getByRole('button',{name:/Confirm.*go live|تأكيد النشر المباشر/}).click());
        if(!(await published.json()).data?.version?.version_uuid) throw Error();
        stage='storefront';
        const storefront=await page.goto('http://'+PREVIEW_HOSTS[0]+'/en',{waitUntil:'domcontentloaded'});
        if(!storefront.ok() || new URL(page.url()).origin!=='http://'+PREVIEW_HOSTS[0]) throw Error();
        await generated.waitFor();
        await page.getByText(marker,{exact:true}).first().waitFor();
        await capture('05-storefront');
        stage='passed';
        return 0;
    } catch {
        if(page) await capture('failed-'+stage).catch(()=>{});
        return 1;
    } finally {
        if(context) await context.close();
        await browser.close();
        await writeFile(join(ARTIFACTS,'result.json'),JSON.stringify({stage,steps}));
        console.log(JSON.stringify({stage,steps}));
    }
}
