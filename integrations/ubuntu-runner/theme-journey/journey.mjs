// Appended to the reviewed browser driver. Reuse its login and browser confinement.
async function generation() {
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
        stage='canvas';
        const layers=page.getByRole('tab',{name:/الطبقات|Layers/}).first();
        if(!await layers.isVisible() && await page.getByRole('button',{name:'Advanced',exact:true}).isVisible())
            await page.getByRole('button',{name:'Advanced',exact:true}).click();
        await layers.click();
        const rows=page.locator('[data-builder-widget-layer-node]');
        await rows.nth(2).waitFor();
        const generated=/^(A writing workshop for every level|Writing course questions)$/;
        await page.getByText(generated).first().waitFor();
        await capture('03-applied');
        const editable=page.locator('.theme-builder-inline-edit[contenteditable=true]').first();
        for(let i=1;i<Math.min(12,await rows.count())&&!await editable.isVisible();i++) await rows.nth(i).click();
        const marker='Our creative writing workshops';
        await post('save',p=>p.includes('/operation-previews')||p.includes('/pages/'),async()=>{
            await editable.fill(marker);await editable.blur();
        });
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
        await page.getByText(generated).first().waitFor();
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
